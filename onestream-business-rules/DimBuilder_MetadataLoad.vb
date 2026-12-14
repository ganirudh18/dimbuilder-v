' =====================================================================================
' DimBuilder_MetadataLoad  (OneStream Extender Business Rule)
' =====================================================================================
' PURPOSE
'   Reads a dimbuilder-exported OneStream metadata XML file from Azure Blob Storage and
'   applies it to this OneStream application's dimension members/relationships, or
'   validates it without committing (dry-run).
'
' HOW IT IS INVOKED
'   Wired as a step inside a Data Management Sequence, e.g. "DimBuilder_Load_<DimType>".
'   dimbuilder's connector calls REST DataManagement/ExecuteSequence naming that sequence.
'   Parameters are passed via the Data Management Step's Custom Substitution fields:
'     CustomSubString1 = Dimension Type   (e.g. "Entity", "Account", "UD1")
'     CustomSubString2 = Mode             ("DRY_RUN" or "COMMIT")
'     CustomSubString3 = Source Blob URL  (a short-lived SAS URL to the XML dimbuilder uploaded)
'     CustomSubString4 = Result Blob URL  (a short-lived SAS URL, with write permission,
'                                           where this rule writes a JSON status/diff report
'                                           for dimbuilder to poll and download afterwards)
'
' VERIFY BEFORE DEPLOYING (not verifiable from public docs -- confirm against your
' OneStream version's Business Rule API Reference, available in the Business Rule
' editor's intellisense / API Overview Guide):
'   - Exact BRApi.Metadata method names/signatures for creating/updating members and
'     relationships (illustrative names used below: BRApi.Metadata.SaveMember,
'     BRApi.Metadata.SaveRelationship). These are almost certainly not the literal
'     method names in your OneStream version -- treat every BRApi.Metadata.* call in
'     this file as a placeholder to be corrected by whoever deploys it.
'   - Whether outbound HTTPS calls (to Azure Blob Storage) are permitted from Extender
'     Business Rules in your environment, or require an External Access / Gateway
'     configuration first.
'   - The exact XML property/field names -- these must match dimbuilder's export format.
'     See src/shared/xmlExport.ts (fieldNameOverrides) in the dimbuilder repo for the
'     authoritative field-name-to-XML-name mapping per dimension type.
' =====================================================================================

Namespace OneStream.BusinessRule.Extender.DimBuilder_MetadataLoad

    Public Class MainClass

        Public Function Main(ByVal si As SessionInfo, ByVal globals As BRGlobals, ByVal api As Object, ByVal args As ExtenderArgs) As Object
            Dim dimensionType As String = args.CustomSubString1
            Dim mode As String = args.CustomSubString2
            Dim sourceBlobUrl As String = args.CustomSubString3
            Dim resultBlobUrl As String = args.CustomSubString4
            Dim isCommit As Boolean = String.Equals(mode, "COMMIT", StringComparison.OrdinalIgnoreCase)

            Dim result As New LoadResult()
            result.DimensionType = dimensionType
            result.Mode = mode

            Try
                ' --- 1. Download the XML dimbuilder staged in Azure Blob Storage ---
                Dim xml As String = DownloadBlob(sourceBlobUrl)

                ' --- 2. Parse it ---
                Dim doc As XDocument = XDocument.Parse(xml)
                Dim dimensionNode = doc.Descendants("dimension").
                    FirstOrDefault(Function(d) String.Equals(CStr(d.Attribute("type")), dimensionType, StringComparison.OrdinalIgnoreCase))

                If dimensionNode Is Nothing Then
                    Throw New Exception($"No <dimension type=""{dimensionType}""> element found in the supplied XML.")
                End If

                ' --- 3. Apply members ---
                For Each memberNode In dimensionNode.Descendants("member")
                    Dim memberKey As String = CStr(memberNode.Attribute("name"))
                    Dim description As String = CStr(memberNode.Attribute("description"))
                    Dim properties As New Dictionary(Of String, String)
                    For Each propNode In memberNode.Descendants("property")
                        Dim propName As String = CStr(propNode.Attribute("name"))
                        Dim propValue As String = CStr(propNode.Attribute("value"))
                        properties(propName) = propValue
                    Next

                    Try
                        ' PLACEHOLDER -- replace with the real BRApi.Metadata member save call
                        ' for this dimension type, honoring isCommit for dry-run vs real save.
                        BRApi.Metadata.SaveMember(si, dimensionType, memberKey, description, properties, isCommit)
                        result.MembersProcessed += 1
                    Catch memberEx As Exception
                        result.Errors.Add($"Member '{memberKey}': {memberEx.Message}")
                    End Try
                Next

                ' --- 4. Apply relationships ---
                For Each relNode In dimensionNode.Descendants("relationship")
                    Dim parentKey As String = CStr(relNode.Attribute("parent"))
                    Dim childKey As String = CStr(relNode.Attribute("child"))
                    Dim aggWeightAttr = relNode.Attribute("aggregationWeight")
                    Dim aggWeight As Double = If(aggWeightAttr IsNot Nothing, CDbl(aggWeightAttr.Value), 1.0)

                    Try
                        ' PLACEHOLDER -- replace with the real BRApi.Metadata relationship save call.
                        BRApi.Metadata.SaveRelationship(si, dimensionType, parentKey, childKey, aggWeight, isCommit)
                        result.RelationshipsProcessed += 1
                    Catch relEx As Exception
                        result.Errors.Add($"Relationship '{parentKey}' -> '{childKey}': {relEx.Message}")
                    End Try
                Next

                ' --- 5. Rebuild dimension cache after a real commit ---
                If isCommit AndAlso result.Errors.Count = 0 Then
                    ' PLACEHOLDER -- confirm the correct cache-refresh call for your version,
                    ' e.g. something under BRApi.Metadata or BRApi.Finance.Cache.
                    BRApi.Metadata.RefreshDimensionCache(si, dimensionType)
                End If

                result.Success = (result.Errors.Count = 0)

            Catch ex As Exception
                result.Success = False
                result.Errors.Add($"Fatal: {ex.Message}")
            End Try

            ' --- 6. Write the structured result back to Blob Storage for dimbuilder to poll ---
            UploadBlob(resultBlobUrl, result.ToJson())

            Return result.Success
        End Function

        ' -------------------------------------------------------------------------------
        ' Azure Blob Storage helpers (plain HTTPS + SAS token, no SDK dependency required)
        ' -------------------------------------------------------------------------------

        Private Function DownloadBlob(sasUrl As String) As String
            Using client As New System.Net.Http.HttpClient()
                Dim response = client.GetAsync(sasUrl).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
                Return response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            End Using
        End Function

        Private Sub UploadBlob(sasUrl As String, content As String)
            Using client As New System.Net.Http.HttpClient()
                Dim body As New System.Net.Http.StringContent(content, System.Text.Encoding.UTF8, "application/json")
                body.Headers.Add("x-ms-blob-type", "BlockBlob")
                Dim response = client.PutAsync(sasUrl, body).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
            End Using
        End Sub

    End Class

    ''' <summary>Structured result written back to Blob Storage so dimbuilder gets more than a bare true/false.</summary>
    Public Class LoadResult
        Public Property Success As Boolean
        Public Property DimensionType As String
        Public Property Mode As String
        Public Property MembersProcessed As Integer = 0
        Public Property RelationshipsProcessed As Integer = 0
        Public Property Errors As New List(Of String)

        Public Function ToJson() As String
            Dim errorsJson As String = String.Join(",", Errors.Select(Function(e) $"""{e.Replace("""", "'")}"""))
            Return $"{{""success"":{Success.ToString().ToLower()},""dimensionType"":""{DimensionType}"",""mode"":""{Mode}"",""membersProcessed"":{MembersProcessed},""relationshipsProcessed"":{RelationshipsProcessed},""errors"":[{errorsJson}]}}"
        End Function
    End Class

End Namespace
