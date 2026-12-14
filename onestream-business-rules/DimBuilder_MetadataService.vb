' =====================================================================================
' DimBuilder_MetadataService  (OneStream Dashboard DataSet Business Rule)
' =====================================================================================
' PURPOSE
'   The single OneStream-side endpoint DimBuilder (running in Snowflake SPCS) talks to.
'   DimBuilder calls the documented REST endpoint
'       POST /OneStreamApi/api/DataProvider/GetAdoDataSetForAdapter?api-version=7.2.0
'   against the Dashboard Data Adapter "DimBuilder_Api", which runs this rule's
'   "DimBuilderApi" data set. Everything is synchronous and request/response:
'   OneStream never makes outbound network calls, so no Blob storage, Snowflake stage,
'   firewall rule or credentials are needed on the OneStream side.
'
' ADAPTER (Application > Presentation > Workspaces > Default > Data Adapters > DimBuilder_Api)
'   Command Type : Method
'   Method Type  : Business Rule
'   Method Query : {DimBuilder_MetadataService}{DimBuilderApi}{Op=|!DB_Op!|, Arg1=|!DB_Arg1!|, Arg2=|!DB_Arg2!|, Arg3=|!DB_Arg3!|}
'   Results Table Name: Result
'
' PROTOCOL (keep in sync with dimbuilder src/server/connectors/onestream/dataProviderClient.ts)
'   Every substitution value arrives base64url(UTF-8) encoded.
'   Ops:
'     Ping                                  -> JSON {ok, app, user}
'     ListDimensions                        -> JSON [{name, dimType, description, memberCount}]
'     ExportDimensions(Arg1 = names, one per line; blank = all)
'                                           -> native OneStream metadata XML
'                                              (MetadataExtract.ExtractXml - same as Load/Extract)
'     PutChunk(Arg1 = runId, Arg2 = seq, Arg3 = gzip+base64url XML piece)
'                                           -> JSON {ok, seq}
'     Apply(Arg1 = runId, Arg2 = validate|commit, Arg3 = expected chunk count)
'                                           -> JSON load report
'   Bulk jobs (large applications; see the "Bulk jobs" region):
'     StartJob(jobId, names, options) / ExtractStep(jobId) / JobStatus(jobId) / GetPart(jobId, seq) / Cleanup(jobId)
'     Each ExtractStep extracts ONE dimension and stores it as self-contained parts of N members, so no
'     single REST call carries a whole application. options "mode=fingerprint" stores per-member hashes
'     instead (delta sync / drift detection). Large exports reuse PutChunk + Apply in batches.
'   Result table columns: Seq (Int32), Encoding ("gzip-base64" | "text"), Data, Error.
'   The payload is Data concatenated in Seq order. A non-empty Error fails the call.
'
' WHAT "Apply" WRITES (v1)
'   - Creates missing members (name + default description) and updates descriptions.
'   - Creates missing parent/child relationships (hierarchy).
'   - Member/relationship PROPERTIES (Currency, AccountType, aggregation weights, Text1..8,
'     varying properties) are NOT written yet: they are counted and reported as warnings so
'     nothing is silently dropped. Use OneStream Load/Extract with DimBuilder's XML export
'     for property changes until v2.
'   - Never deletes members or relationships. Dimensions must already exist in OneStream.
'   - "validate" performs every lookup and check but saves nothing.
'
' VERIFY WHEN COMPILING (OneStream 9.3):
'   Read/extract calls (BRApi.Database.*, BRApi.Finance.Dim.GetDimPk, BRApi.Finance.Members.GetMemberId/GetChildren,
'   MetadataExtract.ExtractXml) compiled on 9.3. The "Metadata writes" region uses the
'   MemberInfo / WritableMember / RelationshipInfo patterns published on the OneStream Community.
' =====================================================================================

Imports System
Imports System.Collections.Generic
Imports System.Data
Imports System.IO
Imports System.IO.Compression
Imports System.Linq
Imports System.Text
Imports System.Xml
Imports System.Xml.Linq
Imports System.Security.Cryptography
Imports Microsoft.VisualBasic
Imports OneStream.Shared.Common
Imports OneStream.Shared.Wcf
Imports OneStream.Shared.Engine
Imports OneStream.Shared.Database
Imports OneStream.Finance.Engine
Imports OneStream.Finance.Database

Namespace OneStream.BusinessRule.DashboardDataSet.DimBuilder_MetadataService

    Public Class MainClass

        Private Const DataSetName As String = "DimBuilderApi"
        Private Const TransferTable As String = "XFW_DimBuilder_Transfer"
        Private Const JobsTable As String = "XFW_DimBuilder_Jobs"
        Private Const FilterTable As String = "XFW_DimBuilder_Filter"
        Private Const ResponseChunkChars As Integer = 1000000
        Private Const DefaultMembersPerPart As Integer = 5000
        Private Const FingerprintLinesPerPart As Integer = 20000

        Public Function Main(ByVal si As SessionInfo, ByVal globals As BRGlobals, ByVal api As Object, ByVal args As DashboardDataSetArgs) As Object
            Select Case args.FunctionType
                Case Is = DashboardDataSetFunctionType.GetDataSetNames
                    Return New List(Of String) From {DataSetName}

                Case Is = DashboardDataSetFunctionType.GetDataSet
                    If Not String.Equals(args.DataSetName, DataSetName, StringComparison.OrdinalIgnoreCase) Then Return Nothing
                    Try
                        Dim op As String = DecodeArg(args, "Op")
                        Dim arg1 As String = DecodeArg(args, "Arg1")
                        Dim arg2 As String = DecodeArg(args, "Arg2")
                        Dim arg3 As String = DecodeArg(args, "Arg3")

                        Select Case op
                            Case "Ping"
                                Return TextResult(Json.Obj(
                                    Json.Prop("ok", True),
                                    Json.Prop("app", si.AppToken.AppName),
                                    Json.Prop("user", si.UserName)))
                            Case "ListDimensions"
                                Return TextResult(ListDimensions(si))
                            Case "ExportDimensions"
                                Return GzipResult(ExportDimensions(si, arg1))
                            Case "PutChunk"
                                Return TextResult(PutChunk(si, arg1, CInt(arg2), arg3))
                            Case "Apply"
                                Return TextResult(Apply(si, arg1, arg2, CInt(If(String.IsNullOrEmpty(arg3), "0", arg3))))
                            Case "StartJob"
                                Return TextResult(StartJob(si, arg1, arg2, arg3))
                            Case "ExtractStep"
                                Return TextResult(ExtractStep(si, arg1))
                            Case "JobStatus"
                                Return TextResult(JobStatus(si, arg1))
                            Case "GetPart"
                                Return GetPart(si, arg1, CInt(arg2))
                            Case "Cleanup"
                                Return TextResult(Cleanup(si, arg1))
                            Case Else
                                Return ErrorResult($"Unknown operation '{op}'.")
                        End Select
                    Catch ex As Exception
                        BRApi.ErrorLog.LogMessage(si, "DimBuilder_MetadataService: " & ex.ToString())
                        Return ErrorResult(ex.Message)
                    End Try
            End Select
            Return Nothing
        End Function

#Region "Operations"

        Private Function ListDimensions(ByVal si As SessionInfo) As String
            Dim sql As String =
                "SELECT d.DimId, d.DimTypeId, d.Name, d.Description, " &
                "(SELECT COUNT(*) FROM Member m WHERE m.DimId = d.DimId) AS MemberCount " &
                "FROM Dim d ORDER BY d.DimTypeId, d.Name"
            Dim items As New List(Of String)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp, sql, False)
                For Each row As DataRow In dt.Rows
                    items.Add(Json.Obj(
                        Json.Prop("name", CStr(row("Name"))),
                        Json.Prop("dimType", DimTypeName(CInt(row("DimTypeId")))),
                        Json.Prop("description", If(IsDBNull(row("Description")), "", CStr(row("Description")))),
                        Json.Prop("memberCount", CInt(row("MemberCount")))))
                Next
            End Using
            Return "[" & String.Join(",", items) & "]"
        End Function

        Private Function ExportDimensions(ByVal si As SessionInfo, ByVal namesArg As String) As String
            Dim names As List(Of String) = namesArg.Split({vbLf, vbCr}, StringSplitOptions.RemoveEmptyEntries).
                Select(Function(n) n.Trim()).Where(Function(n) n.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToList()

            If names.Count = 0 Then
                Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                    Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp, "SELECT Name FROM Dim ORDER BY DimTypeId, Name", False)
                    names = dt.Rows.Cast(Of DataRow)().Select(Function(r) CStr(r("Name"))).ToList()
                End Using
            End If

            Dim xmlOptions As New XmlExtractOptions()
            xmlOptions.ExtractAllItems = False
            Dim extractDict As New Dictionary(Of XmlExtractItemPk, Boolean)
            extractDict.Add(New XmlExtractItemPk(XmlExtractItemType.Dimensions), True)
            For Each name As String In names
                Dim dimPk As DimPk = BRApi.Finance.Dim.GetDimPk(si, name)
                If dimPk Is Nothing OrElse dimPk.DimId = DimConstants.Unknown Then
                    Throw New Exception($"Dimension '{name}' was not found in application '{si.AppToken.AppName}'.")
                End If
                extractDict.Add(New XmlExtractItemPk(XmlExtractItemType.Dimension, dimPk.DimId), True)
            Next

            Using dbConnFW As DbConnInfo = BRApi.Database.CreateFrameworkDbConnInfo(si)
                Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                    Return MetadataExtract.ExtractXml(dbConnFW, dbConnApp, xmlOptions, extractDict)
                End Using
            End Using
        End Function

#End Region

#Region "Bulk jobs (paged extract / fingerprint)"

        ' A bulk job extracts one dimension per ExtractStep call (so no single REST call holds the whole
        ' application) and cuts each dimension into self-contained OneStreamXF documents of N members,
        ' stored gzip+base64 in the transfer table under RunId = jobId. DimBuilder downloads them with
        ' GetPart and parses one small document at a time.
        '   StartJob(jobId, names one per line (blank = all), options "mode=extract|fingerprint;perPart=N;filter=1")
        '   ExtractStep(jobId) -> processes the next pending dimension, returns {done, dim, parts, members, remaining}
        '   JobStatus(jobId)   -> {totalParts, dims:[{name,status,parts,members,error}]}
        '   GetPart(jobId, seq) -> the stored part (Encoding gzip-base64)
        '   Cleanup(jobId)
        ' filter=1: DimBuilder first uploads "dim<TAB>member" lines with PutChunk under runId jobId_f;
        ' only those members (and relationships whose child is one of them) are extracted.

        Private Function StartJob(ByVal si As SessionInfo, ByVal jobId As String, ByVal namesArg As String, ByVal options As String) As String
            ValidateRunId(jobId)
            Dim names As List(Of String) = namesArg.Split({vbLf, vbCr}, StringSplitOptions.RemoveEmptyEntries).
                Select(Function(n) n.Trim()).Where(Function(n) n.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToList()
            Dim opts As Dictionary(Of String, String) = ParseOptions(options)

            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureTransferTable(dbConnApp)
                EnsureJobTables(dbConnApp)
                Dim jobParm As New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId)}
                BRApi.Database.ExecuteActionQuery(dbConnApp,
                    $"DELETE FROM {JobsTable} WHERE JobId = @JobId; DELETE FROM {FilterTable} WHERE JobId = @JobId; DELETE FROM {TransferTable} WHERE RunId = @JobId",
                    jobParm, False, True)

                If names.Count = 0 Then
                    Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp, "SELECT Name FROM Dim ORDER BY DimTypeId, Name", False)
                    names = dt.Rows.Cast(Of DataRow)().Select(Function(r) CStr(r("Name"))).ToList()
                End If
                For Each name As String In names
                    Dim dimPk As DimPk = BRApi.Finance.Dim.GetDimPk(si, name)
                    If dimPk Is Nothing OrElse dimPk.DimId = DimConstants.Unknown Then
                        Throw New Exception($"Dimension '{name}' was not found in application '{si.AppToken.AppName}'.")
                    End If
                Next

                For i As Integer = 0 To names.Count - 1
                    BRApi.Database.ExecuteActionQuery(dbConnApp,
                        $"INSERT INTO {JobsTable} (JobId, DimName, Ord, Status, Parts, Members, Options, Error, CreatedUtc) VALUES (@JobId, @Dim, @Ord, 'pending', 0, 0, @Opts, '', GETUTCDATE())",
                        New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId), New DbParamInfo("@Dim", names(i)), New DbParamInfo("@Ord", i), New DbParamInfo("@Opts", If(options, ""))},
                        False, True)
                Next

                If GetOpt(opts, "filter", "0") = "1" Then
                    Dim filterText As String = ReadTransfer(si, jobId & "_f", 0)
                    Dim rows As New List(Of String())
                    For Each line As String In filterText.Split({vbLf}, StringSplitOptions.RemoveEmptyEntries)
                        Dim tab As Integer = line.IndexOf(ChrW(9))
                        If tab > 0 Then rows.Add({line.Substring(0, tab), line.Substring(tab + 1).TrimEnd(ChrW(13))})
                    Next
                    ' 900 rows x 2 params stays under SQL Server's 2100-parameter limit.
                    For start As Integer = 0 To rows.Count - 1 Step 900
                        Dim parms As New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId)}
                        Dim values As New List(Of String)
                        For k As Integer = start To Math.Min(start + 899, rows.Count - 1)
                            parms.Add(New DbParamInfo($"@D{k}", rows(k)(0)))
                            parms.Add(New DbParamInfo($"@M{k}", rows(k)(1)))
                            values.Add($"(@JobId, @D{k}, @M{k})")
                        Next
                        BRApi.Database.ExecuteActionQuery(dbConnApp,
                            $"INSERT INTO {FilterTable} (JobId, DimName, MemberName) VALUES " & String.Join(", ", values), parms, False, True)
                    Next
                End If
            End Using
            Return Json.Obj(Json.Prop("jobId", jobId), Json.PropArray("dims", names))
        End Function

        Private Function ExtractStep(ByVal si As SessionInfo, ByVal jobId As String) As String
            ValidateRunId(jobId)
            Dim dimName As String = Nothing
            Dim options As String = ""
            Dim remaining As Integer = 0
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureJobTables(dbConnApp)
                Dim parms As New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId)}
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT DimName, Options FROM {JobsTable} WHERE JobId = @JobId AND Status IN ('pending','running') ORDER BY Ord", parms, False)
                If dt.Rows.Count = 0 Then Return Json.Obj(Json.Prop("done", True), Json.Prop("remaining", 0))
                dimName = CStr(dt.Rows(0)("DimName"))
                options = If(IsDBNull(dt.Rows(0)("Options")), "", CStr(dt.Rows(0)("Options")))
                remaining = dt.Rows.Count - 1
                SetJobDimStatus(dbConnApp, jobId, dimName, "running", 0, 0, "")
            End Using

            Try
                Dim opts As Dictionary(Of String, String) = ParseOptions(options)
                Dim filter As HashSet(Of String) = Nothing
                If GetOpt(opts, "filter", "0") = "1" Then filter = LoadFilter(si, jobId, dimName)
                Dim xml As String = ExportDimensions(si, dimName)
                Dim counts As Integer()
                If GetOpt(opts, "mode", "extract") = "fingerprint" Then
                    counts = WriteFingerprintParts(si, jobId, dimName, xml)
                Else
                    Dim perPart As Integer = DefaultMembersPerPart
                    Integer.TryParse(GetOpt(opts, "perPart", DefaultMembersPerPart.ToString()), perPart)
                    counts = WriteExtractParts(si, jobId, xml, Math.Max(perPart, 100), filter)
                End If
                Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                    SetJobDimStatus(dbConnApp, jobId, dimName, "done", counts(0), counts(1), "")
                End Using
                Return Json.Obj(Json.Prop("done", remaining = 0), Json.Prop("dim", dimName), Json.Prop("parts", counts(0)),
                    Json.Prop("members", counts(1)), Json.Prop("remaining", remaining))
            Catch ex As Exception
                Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                    SetJobDimStatus(dbConnApp, jobId, dimName, "error", 0, 0, ex.Message)
                End Using
                Throw New Exception($"Extract of dimension '{dimName}' failed: {ex.Message}")
            End Try
        End Function

        Private Function JobStatus(ByVal si As SessionInfo, ByVal jobId As String) As String
            ValidateRunId(jobId)
            Dim items As New List(Of String)
            Dim totalParts As Integer = 0
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureJobTables(dbConnApp)
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT DimName, Status, Parts, Members, Error FROM {JobsTable} WHERE JobId = @JobId ORDER BY Ord",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId)}, False)
                For Each row As DataRow In dt.Rows
                    totalParts += CInt(row("Parts"))
                    items.Add(Json.Obj(Json.Prop("name", CStr(row("DimName"))), Json.Prop("status", CStr(row("Status"))),
                        Json.Prop("parts", CInt(row("Parts"))), Json.Prop("members", CInt(row("Members"))),
                        Json.Prop("error", If(IsDBNull(row("Error")), "", CStr(row("Error"))))))
                Next
            End Using
            Return Json.Obj(Json.Prop("totalParts", totalParts), """dims"":[" & String.Join(",", items) & "]")
        End Function

        Private Function GetPart(ByVal si As SessionInfo, ByVal jobId As String, ByVal seq As Integer) As DataTable
            ValidateRunId(jobId)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT Data FROM {TransferTable} WHERE RunId = @JobId AND Seq = @Seq",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId), New DbParamInfo("@Seq", seq)}, False)
                If dt.Rows.Count = 0 Then Return ErrorResult($"Part {seq} of job {jobId} was not found (expired or cleaned up).")
                Return ChunkedResult(CStr(dt.Rows(0)("Data")), "gzip-base64")
            End Using
        End Function

        Private Function Cleanup(ByVal si As SessionInfo, ByVal jobId As String) As String
            ValidateRunId(jobId)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureTransferTable(dbConnApp)
                EnsureJobTables(dbConnApp)
                BRApi.Database.ExecuteActionQuery(dbConnApp,
                    $"DELETE FROM {TransferTable} WHERE RunId = @JobId OR RunId = @FilterRun; DELETE FROM {JobsTable} WHERE JobId = @JobId; DELETE FROM {FilterTable} WHERE JobId = @JobId",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId), New DbParamInfo("@FilterRun", jobId & "_f")}, False, True)
            End Using
            Return Json.Obj(Json.Prop("ok", True))
        End Function

        ''' <summary>Streams one dimension's extract and writes self-contained documents of perPart members, then relationships.</summary>
        Private Function WriteExtractParts(ByVal si As SessionInfo, ByVal jobId As String, ByVal xml As String, ByVal perPart As Integer, ByVal filter As HashSet(Of String)) As Integer()
            Dim version As String = ""
            Dim header As XElement = Nothing
            Dim extras As New List(Of XElement)
            Dim memberBuf As New List(Of XElement)
            Dim relBuf As New List(Of XElement)
            Dim parts As Integer = 0
            Dim members As Integer = 0
            Dim section As String = ""
            Dim seq As Integer = NextPartSeq(si, jobId)
            Dim headerWritten As Boolean = False

            Dim flush = Sub(memberEls As List(Of XElement), relEls As List(Of XElement))
                            Dim dimEl As New XElement(header)
                            If Not headerWritten Then
                                For Each extra As XElement In extras
                                    dimEl.Add(extra)
                                Next
                                headerWritten = True
                            End If
                            dimEl.Add(New XElement("members", memberEls))
                            dimEl.Add(New XElement("relationships", relEls))
                            Dim doc As New XElement("OneStreamXF", New XAttribute("version", version),
                                New XElement("metadataRoot", New XElement("dimensions", dimEl)))
                            SavePart(si, jobId, seq, GzipBase64(doc.ToString(SaveOptions.DisableFormatting)))
                            seq += 1
                            parts += 1
                        End Sub

            Dim settings As New XmlReaderSettings With {.IgnoreWhitespace = True, .DtdProcessing = DtdProcessing.Prohibit}
            Using r As XmlReader = XmlReader.Create(New StringReader(xml), settings)
                r.Read()
                Do While Not r.EOF
                    If r.NodeType = XmlNodeType.Element Then
                        Select Case r.LocalName
                            Case "OneStreamXF"
                                version = If(r.GetAttribute("version"), "")
                                r.Read()
                            Case "metadataRoot", "dimensions"
                                r.Read()
                            Case "dimension"
                                header = ReadElementHeader(r)
                                r.Read()
                            Case "members", "relationships"
                                section = r.LocalName
                                r.Read()
                            Case "member"
                                If section = "members" Then
                                    Dim el As XElement = CType(XNode.ReadFrom(r), XElement)
                                    If filter Is Nothing OrElse filter.Contains(CStr(el.Attribute("name"))) Then
                                        memberBuf.Add(el)
                                        members += 1
                                        If memberBuf.Count >= perPart Then
                                            flush(memberBuf, New List(Of XElement))
                                            memberBuf = New List(Of XElement)
                                        End If
                                    End If
                                Else
                                    r.Read()
                                End If
                            Case "relationship"
                                If section = "relationships" Then
                                    Dim el As XElement = CType(XNode.ReadFrom(r), XElement)
                                    If filter Is Nothing OrElse filter.Contains(CStr(el.Attribute("child"))) Then
                                        relBuf.Add(el)
                                        If relBuf.Count >= perPart * 2 Then
                                            If memberBuf.Count > 0 Then
                                                flush(memberBuf, relBuf)
                                                memberBuf = New List(Of XElement)
                                            Else
                                                flush(New List(Of XElement), relBuf)
                                            End If
                                            relBuf = New List(Of XElement)
                                        End If
                                    End If
                                Else
                                    r.Read()
                                End If
                            Case Else
                                If header IsNot Nothing AndAlso section = "" Then
                                    extras.Add(CType(XNode.ReadFrom(r), XElement))
                                Else
                                    r.Read()
                                End If
                        End Select
                    ElseIf r.NodeType = XmlNodeType.EndElement AndAlso (r.LocalName = "members" OrElse r.LocalName = "relationships") Then
                        section = ""
                        r.Read()
                    Else
                        r.Read()
                    End If
                Loop
            End Using

            If header Is Nothing Then Throw New Exception("The extract contained no <dimension> element.")
            If memberBuf.Count > 0 OrElse relBuf.Count > 0 OrElse parts = 0 Then flush(memberBuf, relBuf)
            Return {parts, members}
        End Function

        ''' <summary>One JSON line per member: name, description, SHA-256 of the member element, parents.</summary>
        Private Function WriteFingerprintParts(ByVal si As SessionInfo, ByVal jobId As String, ByVal dimName As String, ByVal xml As String) As Integer()
            Dim doc As XDocument = XDocument.Parse(xml)
            Dim parents As New Dictionary(Of String, List(Of String))(StringComparer.Ordinal)
            For Each rel As XElement In doc.Descendants("relationship")
                Dim child As String = CStr(rel.Attribute("child"))
                Dim parent As String = CStr(rel.Attribute("parent"))
                If String.IsNullOrEmpty(child) OrElse String.IsNullOrEmpty(parent) Then Continue For
                Dim list As List(Of String) = Nothing
                If Not parents.TryGetValue(child, list) Then
                    list = New List(Of String)
                    parents(child) = list
                End If
                list.Add(parent)
            Next
            ' Top-level members: the extract may not list links to the hierarchy root, so ask OneStream.
            Try
                Dim dimPk As DimPk = BRApi.Finance.Dim.GetDimPk(si, dimName)
                Dim topLevel As List(Of Member) = BRApi.Finance.Members.GetChildren(si, dimPk, DimConstants.Root)
                If topLevel IsNot Nothing Then
                    For Each top As Member In topLevel
                        Dim list As List(Of String) = Nothing
                        If Not parents.TryGetValue(top.Name, list) Then
                            list = New List(Of String)
                            parents(top.Name) = list
                        End If
                        If Not list.Any(Function(p) String.Equals(p, "root", StringComparison.OrdinalIgnoreCase)) Then list.Add("root")
                    Next
                End If
            Catch
                ' Root lookup is best effort; parents from the extract are still reported.
            End Try

            Dim seq As Integer = NextPartSeq(si, jobId)
            Dim lines As New StringBuilder()
            Dim lineCount As Integer = 0
            Dim parts As Integer = 0
            Dim members As Integer = 0
            Using sha As SHA256 = SHA256.Create()
                For Each member As XElement In doc.Descendants("member")
                    Dim name As String = CStr(member.Attribute("name"))
                    If String.IsNullOrEmpty(name) Then Continue For
                    Dim hash As String = Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(member.ToString(SaveOptions.DisableFormatting)))).Substring(0, 22)
                    Dim memberParents As List(Of String) = Nothing
                    If Not parents.TryGetValue(name, memberParents) Then memberParents = New List(Of String)
                    lines.Append(Json.Obj(Json.Prop("d", dimName), Json.Prop("m", name), Json.Prop("h", hash),
                        Json.Prop("desc", If(CStr(member.Attribute("description")), "")), Json.PropArray("p", memberParents))).Append(ChrW(10))
                    lineCount += 1
                    members += 1
                    If lineCount >= FingerprintLinesPerPart Then
                        SavePart(si, jobId, seq, GzipBase64(lines.ToString()))
                        seq += 1
                        parts += 1
                        lines.Clear()
                        lineCount = 0
                    End If
                Next
            End Using
            If lineCount > 0 OrElse parts = 0 Then
                SavePart(si, jobId, seq, GzipBase64(lines.ToString()))
                parts += 1
            End If
            Return {parts, members}
        End Function

        Private Shared Function ReadElementHeader(ByVal r As XmlReader) As XElement
            Dim el As New XElement(r.LocalName)
            If r.MoveToFirstAttribute() Then
                Do
                    If r.Prefix <> "xmlns" AndAlso r.LocalName <> "xmlns" Then el.SetAttributeValue(r.LocalName, r.Value)
                Loop While r.MoveToNextAttribute()
                r.MoveToElement()
            End If
            Return el
        End Function

        Private Function NextPartSeq(ByVal si As SessionInfo, ByVal jobId As String) As Integer
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT ISNULL(MAX(Seq), -1) + 1 AS NextSeq FROM {TransferTable} WHERE RunId = @JobId",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId)}, False)
                Return CInt(dt.Rows(0)("NextSeq"))
            End Using
        End Function

        Private Sub SavePart(ByVal si As SessionInfo, ByVal jobId As String, ByVal seq As Integer, ByVal data As String)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                BRApi.Database.ExecuteActionQuery(dbConnApp,
                    $"INSERT INTO {TransferTable} (RunId, Seq, Data, CreatedUtc) VALUES (@JobId, @Seq, @Data, GETUTCDATE())",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId), New DbParamInfo("@Seq", seq), New DbParamInfo("@Data", data)},
                    False, True)
            End Using
        End Sub

        Private Function LoadFilter(ByVal si As SessionInfo, ByVal jobId As String, ByVal dimName As String) As HashSet(Of String)
            Dim result As New HashSet(Of String)(StringComparer.Ordinal)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT MemberName FROM {FilterTable} WHERE JobId = @JobId AND DimName = @Dim",
                    New List(Of DbParamInfo) From {New DbParamInfo("@JobId", jobId), New DbParamInfo("@Dim", dimName)}, False)
                For Each row As DataRow In dt.Rows
                    result.Add(CStr(row("MemberName")))
                Next
            End Using
            Return result
        End Function

        Private Sub SetJobDimStatus(ByVal dbConnApp As DbConnInfo, ByVal jobId As String, ByVal dimName As String, ByVal status As String,
                                    ByVal parts As Integer, ByVal members As Integer, ByVal errorText As String)
            BRApi.Database.ExecuteActionQuery(dbConnApp,
                $"UPDATE {JobsTable} SET Status = @Status, Parts = @Parts, Members = @Members, Error = @Error WHERE JobId = @JobId AND DimName = @Dim",
                New List(Of DbParamInfo) From {New DbParamInfo("@Status", status), New DbParamInfo("@Parts", parts), New DbParamInfo("@Members", members),
                    New DbParamInfo("@Error", If(errorText, "")), New DbParamInfo("@JobId", jobId), New DbParamInfo("@Dim", dimName)},
                False, True)
        End Sub

        Private Sub EnsureJobTables(ByVal dbConnApp As DbConnInfo)
            BRApi.Database.ExecuteActionQuery(dbConnApp,
                $"IF OBJECT_ID('{JobsTable}', 'U') IS NULL " &
                $"CREATE TABLE {JobsTable} (JobId NVARCHAR(64) NOT NULL, DimName NVARCHAR(200) NOT NULL, Ord INT NOT NULL, Status NVARCHAR(20) NOT NULL, " &
                $"Parts INT NOT NULL, Members INT NOT NULL, Options NVARCHAR(400) NULL, Error NVARCHAR(MAX) NULL, CreatedUtc DATETIME NOT NULL, " &
                $"CONSTRAINT PK_{JobsTable} PRIMARY KEY (JobId, DimName)); " &
                $"IF OBJECT_ID('{FilterTable}', 'U') IS NULL " &
                $"CREATE TABLE {FilterTable} (JobId NVARCHAR(64) NOT NULL, DimName NVARCHAR(200) NOT NULL, MemberName NVARCHAR(500) NOT NULL); " &
                $"DELETE FROM {JobsTable} WHERE CreatedUtc < DATEADD(day, -2, GETUTCDATE());",
                False, True)
        End Sub

        Private Shared Function ParseOptions(ByVal options As String) As Dictionary(Of String, String)
            Dim result As New Dictionary(Of String, String)(StringComparer.OrdinalIgnoreCase)
            For Each pair As String In If(options, "").Split({";"c}, StringSplitOptions.RemoveEmptyEntries)
                Dim eq As Integer = pair.IndexOf("="c)
                If eq > 0 Then result(pair.Substring(0, eq).Trim()) = pair.Substring(eq + 1).Trim()
            Next
            Return result
        End Function

        Private Shared Function GetOpt(ByVal opts As Dictionary(Of String, String), ByVal key As String, ByVal fallback As String) As String
            Dim value As String = Nothing
            Return If(opts.TryGetValue(key, value) AndAlso Not String.IsNullOrEmpty(value), value, fallback)
        End Function

#End Region

#Region "Apply"

        Private Function PutChunk(ByVal si As SessionInfo, ByVal runId As String, ByVal seq As Integer, ByVal data As String) As String
            ValidateRunId(runId)
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureTransferTable(dbConnApp)
                Dim parms As New List(Of DbParamInfo) From {
                    New DbParamInfo("@RunId", runId),
                    New DbParamInfo("@Seq", seq),
                    New DbParamInfo("@Data", data)
                }
                BRApi.Database.ExecuteActionQuery(dbConnApp,
                    $"DELETE FROM {TransferTable} WHERE RunId = @RunId AND Seq = @Seq; " &
                    $"INSERT INTO {TransferTable} (RunId, Seq, Data, CreatedUtc) VALUES (@RunId, @Seq, @Data, GETUTCDATE())",
                    parms, False, True)
            End Using
            Return Json.Obj(Json.Prop("ok", True), Json.Prop("seq", seq))
        End Function

        Private Function Apply(ByVal si As SessionInfo, ByVal runId As String, ByVal mode As String, ByVal expectedChunks As Integer) As String
            ValidateRunId(runId)
            Dim isCommit As Boolean = String.Equals(mode, "commit", StringComparison.OrdinalIgnoreCase)
            Dim xml As String = ReadTransfer(si, runId, expectedChunks)

            Dim report As New LoadReport With {.Mode = If(isCommit, "commit", "validate")}
            Dim doc As XDocument = XDocument.Parse(xml)
            For Each dimNode As XElement In doc.Descendants("dimension")
                report.Dimensions.Add(ApplyDimension(si, dimNode, isCommit))
            Next
            If report.Dimensions.Count = 0 Then report.Errors.Add("The uploaded XML contains no <dimension> elements.")
            report.Success = report.Errors.Count = 0 AndAlso report.Dimensions.All(Function(d) d.Errors.Count = 0)
            Return report.ToJson()
        End Function

        Private Function ApplyDimension(ByVal si As SessionInfo, ByVal dimNode As XElement, ByVal isCommit As Boolean) As DimensionReport
            Dim dimName As String = CStr(dimNode.Attribute("name"))
            Dim result As New DimensionReport With {.DimensionName = dimName, .DimensionType = CStr(dimNode.Attribute("type"))}

            Dim dimPk As DimPk = BRApi.Finance.Dim.GetDimPk(si, dimName)
            If dimPk Is Nothing OrElse dimPk.DimId = DimConstants.Unknown Then
                result.Errors.Add($"Dimension '{dimName}' does not exist in OneStream. Create it first (DimBuilder does not create dimensions).")
                Return result
            End If

            ' --- Members ---
            Dim fileMembers As New HashSet(Of String)(StringComparer.OrdinalIgnoreCase)
            Dim propertyCount As Integer = 0
            For Each memberNode As XElement In dimNode.Descendants("member")
                Dim name As String = CStr(memberNode.Attribute("name"))
                If String.IsNullOrWhiteSpace(name) Then Continue For
                If Not fileMembers.Add(name) Then
                    result.Errors.Add($"Member '{name}' appears more than once.")
                    Continue For
                End If
                Dim description As String = If(CStr(memberNode.Attribute("description")), "")
                propertyCount += memberNode.Descendants("property").Count()
                Try
                    Dim existingId As Integer = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, name)
                    If existingId = DimConstants.Unknown Then
                        result.MembersNew += 1
                        If isCommit Then MetadataWriter.CreateMember(si, dimPk, name, description)
                    Else
                        result.MembersUpdated += 1
                        If isCommit Then MetadataWriter.UpdateDescription(si, dimPk, name, description)
                    End If
                Catch ex As Exception
                    result.Errors.Add($"Member '{name}': {ex.Message}")
                End Try
            Next

            ' --- Relationships ---
            Dim weightsNotApplied As Integer = 0
            For Each relNode As XElement In dimNode.Descendants("relationship")
                Dim parentName As String = CStr(relNode.Attribute("parent"))
                Dim childName As String = CStr(relNode.Attribute("child"))
                If String.IsNullOrWhiteSpace(parentName) OrElse String.IsNullOrWhiteSpace(childName) Then Continue For
                Dim weight As String = CStr(relNode.Attribute("aggregationWeight"))
                If Not String.IsNullOrEmpty(weight) AndAlso weight <> "1" AndAlso weight <> "1.0" Then weightsNotApplied += 1
                Try
                    Dim parentId As Integer = MetadataWriter.ResolveParentId(si, dimPk, parentName)
                    Dim childId As Integer = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, childName)
                    If parentId = DimConstants.Unknown AndAlso Not fileMembers.Contains(parentName) Then
                        result.Errors.Add($"Relationship {parentName} -> {childName}: parent does not exist in OneStream or the file.")
                        Continue For
                    End If
                    If childId = DimConstants.Unknown AndAlso Not fileMembers.Contains(childName) Then
                        result.Errors.Add($"Relationship {parentName} -> {childName}: child does not exist in OneStream or the file.")
                        Continue For
                    End If
                    Dim exists As Boolean = parentId <> DimConstants.Unknown AndAlso childId <> DimConstants.Unknown AndAlso
                        MetadataWriter.RelationshipExists(si, dimPk, parentId, childId)
                    If exists Then
                        result.RelationshipsUpdated += 1
                    Else
                        result.RelationshipsNew += 1
                        If isCommit Then
                            ' Members created above now have ids.
                            If parentId = DimConstants.Unknown Then parentId = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, parentName)
                            If childId = DimConstants.Unknown Then childId = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, childName)
                            MetadataWriter.CreateRelationship(si, dimPk, parentId, childId)
                        End If
                    End If
                Catch ex As Exception
                    result.Errors.Add($"Relationship {parentName} -> {childName}: {ex.Message}")
                End Try
            Next

            ' --- Relationship removals (mirror mode: links in OneStream that DimBuilder no longer has) ---
            ' Applied after all additions so a moved member always has its new parent first.
            For Each removeNode As XElement In dimNode.Descendants("removeRelationship")
                Dim parentName As String = CStr(removeNode.Attribute("parent"))
                Dim childName As String = CStr(removeNode.Attribute("child"))
                If String.IsNullOrWhiteSpace(parentName) OrElse String.IsNullOrWhiteSpace(childName) Then Continue For
                Try
                    Dim parentId As Integer = MetadataWriter.ResolveParentId(si, dimPk, parentName)
                    Dim childId As Integer = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, childName)
                    If parentId = DimConstants.Unknown OrElse childId = DimConstants.Unknown OrElse
                        Not MetadataWriter.RelationshipExists(si, dimPk, parentId, childId) Then Continue For
                    result.RelationshipsRemoved += 1
                    If isCommit Then MetadataWriter.RemoveRelationship(si, dimPk, parentId, childId)
                Catch ex As Exception
                    result.Errors.Add($"Remove relationship {parentName} -> {childName}: {ex.Message}")
                End Try
            Next

            If propertyCount > 0 Then result.Warnings.Add($"{propertyCount} member properties are not written by this version (members, descriptions and hierarchy only).")
            If weightsNotApplied > 0 Then result.Warnings.Add($"{weightsNotApplied} non-default aggregation weights are not written by this version.")
            Return result
        End Function

#End Region

#Region "Metadata writes"

        ' Patterns follow OneStream Community answers from OneStream employees (BRApi.Finance.MemberAdmin):
        '   create member  -> New Member + New MemberInfo(member) + SaveMemberInfo(si, info, True, False, False, TriStateBool.TrueValue)
        '   edit member    -> ReadWritableMemberNoCache + SaveMemberInfo(si, True, writableMember, False, Nothing, False, Nothing, TriStateBool.FalseValue)
        '   add relation   -> New Relationship(pk, dimId, InsertAsLastSibling, 1) with DimId + UDAggWeight set (otherwise
        '                     the child ends up orphaned) + SaveRelationshipInfo(si, New RelationshipInfo(rel, Nothing), options)
        Private NotInheritable Class MetadataWriter

            ''' <summary>Member id of a parent; "root" (any case) is the hierarchy root.</summary>
            Public Shared Function ResolveParentId(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal parentName As String) As Integer
                If String.Equals(parentName, "root", StringComparison.OrdinalIgnoreCase) Then
                    Dim namedRoot As Integer = BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, parentName)
                    Return If(namedRoot <> DimConstants.Unknown, namedRoot, DimConstants.Root)
                End If
                Return BRApi.Finance.Members.GetMemberId(si, dimPk.DimTypeId, parentName)
            End Function

            Public Shared Sub CreateMember(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal name As String, ByVal description As String)
                Dim memberPk As New MemberPk(dimPk.DimTypeId, DimConstants.Unknown)
                Dim newMember As New Member(memberPk, name, description, dimPk.DimId)
                Dim memberInfo As New MemberInfo(newMember)
                BRApi.Finance.MemberAdmin.SaveMemberInfo(si, memberInfo, True, False, False, TriStateBool.TrueValue)
            End Sub

            Public Shared Sub UpdateDescription(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal name As String, ByVal description As String)
                If String.IsNullOrEmpty(description) Then Return
                Dim writable As WritableMember = BRApi.Finance.Members.ReadWritableMemberNoCache(si, dimPk.DimTypeId, name)
                If writable Is Nothing OrElse String.Equals(writable.Description, description, StringComparison.Ordinal) Then Return
                writable.Description = description
                BRApi.Finance.MemberAdmin.SaveMemberInfo(si, True, writable, False, Nothing, False, Nothing, TriStateBool.FalseValue)
            End Sub

            Public Shared Function RelationshipExists(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal parentId As Integer, ByVal childId As Integer) As Boolean
                Dim children As List(Of Member) = BRApi.Finance.Members.GetChildren(si, dimPk, parentId)
                Return children IsNot Nothing AndAlso children.Any(Function(m) m.MemberId = childId)
            End Function

            Public Shared Sub CreateRelationship(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal parentId As Integer, ByVal childId As Integer)
                Dim relPk As New RelationshipPk(dimPk.DimTypeId, parentId, childId)
                Dim rel As New Relationship(relPk, dimPk.DimId, RelationshipMovementType.InsertAsLastSibling, 1)
                rel.DimId = dimPk.DimId
                rel.UDAggWeight = 1
                Dim relInfo As New RelationshipInfo(rel, Nothing)
                BRApi.Finance.MemberAdmin.SaveRelationshipInfo(si, relInfo, New RelationshipPositionOptions())
            End Sub

            ''' <summary>Removes one parent/child link. The member itself (and its data) is kept; it becomes an orphan only if this was its last parent.</summary>
            Public Shared Sub RemoveRelationship(ByVal si As SessionInfo, ByVal dimPk As DimPk, ByVal parentId As Integer, ByVal childId As Integer)
                Dim relPks As New List(Of RelationshipPk) From {New RelationshipPk(dimPk.DimTypeId, parentId, childId)}
                BRApi.Finance.MemberAdmin.RemoveRelationships(si, dimPk, relPks, True)
            End Sub
        End Class

#End Region

#Region "Transfer table"

        Private Sub EnsureTransferTable(ByVal dbConnApp As DbConnInfo)
            BRApi.Database.ExecuteActionQuery(dbConnApp,
                $"IF OBJECT_ID('{TransferTable}', 'U') IS NULL " &
                $"CREATE TABLE {TransferTable} (RunId NVARCHAR(64) NOT NULL, Seq INT NOT NULL, Data NVARCHAR(MAX) NOT NULL, CreatedUtc DATETIME NOT NULL, " &
                $"CONSTRAINT PK_{TransferTable} PRIMARY KEY (RunId, Seq)); " &
                $"DELETE FROM {TransferTable} WHERE CreatedUtc < DATEADD(day, -1, GETUTCDATE());",
                False, True)
        End Sub

        Private Function ReadTransfer(ByVal si As SessionInfo, ByVal runId As String, ByVal expectedChunks As Integer) As String
            Dim encoded As New StringBuilder()
            Using dbConnApp As DbConnInfo = BRApi.Database.CreateApplicationDbConnInfo(si)
                EnsureTransferTable(dbConnApp)
                Dim parms As New List(Of DbParamInfo) From {New DbParamInfo("@RunId", runId)}
                Dim dt As DataTable = BRApi.Database.ExecuteSql(dbConnApp,
                    $"SELECT Seq, Data FROM {TransferTable} WHERE RunId = @RunId ORDER BY Seq", parms, False)
                If expectedChunks > 0 AndAlso dt.Rows.Count <> expectedChunks Then
                    Throw New Exception($"Upload incomplete: expected {expectedChunks} parts, received {dt.Rows.Count}.")
                End If
                For Each row As DataRow In dt.Rows
                    encoded.Append(CStr(row("Data")))
                Next
                BRApi.Database.ExecuteActionQuery(dbConnApp, $"DELETE FROM {TransferTable} WHERE RunId = @RunId", parms, False, True)
            End Using
            If encoded.Length = 0 Then Throw New Exception("No uploaded data found for this run.")
            Return GunzipBase64Url(encoded.ToString())
        End Function

        Private Shared Sub ValidateRunId(ByVal runId As String)
            If String.IsNullOrEmpty(runId) OrElse runId.Length > 64 OrElse Not runId.All(Function(c) Char.IsLetterOrDigit(c) OrElse c = "-"c OrElse c = "_"c) Then
                Throw New Exception("Invalid run id.")
            End If
        End Sub

#End Region

#Region "Encoding helpers"

        Private Shared Function DecodeArg(ByVal args As DashboardDataSetArgs, ByVal name As String) As String
            Dim raw As String = Nothing
            If args.NameValuePairs Is Nothing OrElse Not args.NameValuePairs.TryGetValue(name, raw) OrElse String.IsNullOrEmpty(raw) Then Return ""
            raw = raw.Trim().Trim("["c, "]"c)
            If raw.StartsWith("|!") Then Return "" ' substitution variable was not supplied
            Return Encoding.UTF8.GetString(FromBase64Url(raw))
        End Function

        Private Shared Function FromBase64Url(ByVal value As String) As Byte()
            Dim s As String = value.Replace("-"c, "+"c).Replace("_"c, "/"c)
            Select Case s.Length Mod 4
                Case 2 : s &= "=="
                Case 3 : s &= "="
            End Select
            Return Convert.FromBase64String(s)
        End Function

        Private Shared Function GunzipBase64Url(ByVal value As String) As String
            Using input As New MemoryStream(FromBase64Url(value))
                Using gzip As New GZipStream(input, CompressionMode.Decompress)
                    Using reader As New StreamReader(gzip, Encoding.UTF8)
                        Return reader.ReadToEnd()
                    End Using
                End Using
            End Using
        End Function

        Private Shared Function GzipBase64(ByVal value As String) As String
            Using output As New MemoryStream()
                Using gzip As New GZipStream(output, CompressionLevel.Optimal, True)
                    Dim bytes As Byte() = Encoding.UTF8.GetBytes(value)
                    gzip.Write(bytes, 0, bytes.Length)
                End Using
                Return Convert.ToBase64String(output.ToArray())
            End Using
        End Function

        Private Shared Function NewResultTable() As DataTable
            Dim dt As New DataTable("Result")
            dt.Columns.Add("Seq", GetType(Integer))
            dt.Columns.Add("Encoding", GetType(String))
            dt.Columns.Add("Data", GetType(String))
            dt.Columns.Add("Error", GetType(String))
            Return dt
        End Function

        Private Shared Function ChunkedResult(ByVal payload As String, ByVal encodingName As String) As DataTable
            Dim dt As DataTable = NewResultTable()
            Dim seq As Integer = 0
            Dim offset As Integer = 0
            Do
                Dim length As Integer = Math.Min(ResponseChunkChars, payload.Length - offset)
                dt.Rows.Add(seq, encodingName, payload.Substring(offset, Math.Max(length, 0)), "")
                offset += length
                seq += 1
            Loop While offset < payload.Length
            Return dt
        End Function

        Private Shared Function TextResult(ByVal payload As String) As DataTable
            Return ChunkedResult(payload, "text")
        End Function

        Private Shared Function GzipResult(ByVal payload As String) As DataTable
            Return ChunkedResult(GzipBase64(payload), "gzip-base64")
        End Function

        Private Shared Function ErrorResult(ByVal message As String) As DataTable
            Dim dt As DataTable = NewResultTable()
            dt.Rows.Add(0, "text", "", If(String.IsNullOrEmpty(message), "Unknown error", message))
            Return dt
        End Function

        Private Shared Function DimTypeName(ByVal dimTypeId As Integer) As String
            Try
                Return DimType.GetItem(dimTypeId).Name
            Catch
                Return dimTypeId.ToString()
            End Try
        End Function

#End Region

    End Class

#Region "Report + JSON"

    Public Class DimensionReport
        Public Property DimensionName As String = ""
        Public Property DimensionType As String = ""
        Public Property MembersNew As Integer
        Public Property MembersUpdated As Integer
        Public Property RelationshipsNew As Integer
        Public Property RelationshipsUpdated As Integer
        Public Property RelationshipsRemoved As Integer
        Public Property Errors As New List(Of String)
        Public Property Warnings As New List(Of String)

        Public Function ToJson() As String
            Return Json.Obj(
                Json.Prop("dimensionName", DimensionName),
                Json.Prop("dimensionType", DimensionType),
                Json.Prop("membersNew", MembersNew),
                Json.Prop("membersUpdated", MembersUpdated),
                Json.Prop("relationshipsNew", RelationshipsNew),
                Json.Prop("relationshipsUpdated", RelationshipsUpdated),
                Json.Prop("relationshipsRemoved", RelationshipsRemoved),
                Json.PropArray("errors", Errors),
                Json.PropArray("warnings", Warnings))
        End Function
    End Class

    Public Class LoadReport
        Public Property Success As Boolean
        Public Property Mode As String = "validate"
        Public Property Dimensions As New List(Of DimensionReport)
        Public Property Errors As New List(Of String)

        Public Function ToJson() As String
            Return Json.Obj(
                Json.Prop("success", Success),
                Json.Prop("mode", Mode),
                """dimensions"":[" & String.Join(",", Dimensions.Select(Function(d) d.ToJson())) & "]",
                Json.PropArray("errors", Errors))
        End Function
    End Class

    Public NotInheritable Class Json
        Public Shared Function Esc(ByVal value As String) As String
            If value Is Nothing Then Return """"""
            Dim sb As New StringBuilder("""")
            For Each c As Char In value
                Select Case c
                    Case """"c : sb.Append("\""")
                    Case "\"c : sb.Append("\\")
                    Case ChrW(10) : sb.Append("\n")
                    Case ChrW(13) : sb.Append("\r")
                    Case ChrW(9) : sb.Append("\t")
                    Case Else
                        If AscW(c) < 32 Then sb.Append("\u" & AscW(c).ToString("x4")) Else sb.Append(c)
                End Select
            Next
            Return sb.Append("""").ToString()
        End Function

        Public Shared Function Prop(ByVal name As String, ByVal value As String) As String
            Return Esc(name) & ":" & Esc(value)
        End Function

        Public Shared Function Prop(ByVal name As String, ByVal value As Integer) As String
            Return Esc(name) & ":" & value.ToString(Globalization.CultureInfo.InvariantCulture)
        End Function

        Public Shared Function Prop(ByVal name As String, ByVal value As Boolean) As String
            Return Esc(name) & ":" & If(value, "true", "false")
        End Function

        Public Shared Function PropArray(ByVal name As String, ByVal values As IEnumerable(Of String)) As String
            Return Esc(name) & ":[" & String.Join(",", values.Select(Function(v) Esc(v))) & "]"
        End Function

        Public Shared Function Obj(ByVal ParamArray props As String()) As String
            Return "{" & String.Join(",", props) & "}"
        End Function
    End Class

#End Region

End Namespace
