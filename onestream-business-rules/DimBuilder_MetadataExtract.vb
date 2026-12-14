' =====================================================================================
' DimBuilder_MetadataExtract  (OneStream Extender Business Rule)
' =====================================================================================
' PURPOSE
'   Reads this OneStream application's current members/relationships for a given
'   dimension type and writes them out as XML (in dimbuilder's expected format) to
'   Azure Blob Storage, so dimbuilder can pull/download and preview them.
'
' HOW IT IS INVOKED
'   Wired as a step inside a Data Management Sequence, e.g. "DimBuilder_Extract_<DimType>".
'   dimbuilder's connector calls REST DataManagement/ExecuteSequence naming that sequence.
'   Parameters passed via the Data Management Step's Custom Substitution fields:
'     CustomSubString1 = Dimension Type    (e.g. "Entity", "Account", "UD1")
'     CustomSubString2 = Destination Blob URL (a short-lived SAS URL, with write
'                                               permission, where this rule uploads
'                                               the extracted XML)
'
' VERIFY BEFORE DEPLOYING (see DimBuilder_MetadataLoad.vb header for the same caveats --
' this file has the identical set of placeholders that need your OneStream developer's
' confirmation against the real BRApi.Metadata surface):
'   - Exact BRApi.Metadata methods for listing members/relationships for a dimension.
'   - Exact property names to emit so dimbuilder's xmlImport.ts round-trips correctly --
'     cross-check against src/shared/xmlExport.ts (fieldNameOverrides) and
'     src/shared/oneStreamPropertyDictionary.ts in the dimbuilder repo.
' =====================================================================================

Namespace OneStream.BusinessRule.Extender.DimBuilder_MetadataExtract

    Public Class MainClass

        Public Function Main(ByVal si As SessionInfo, ByVal globals As BRGlobals, ByVal api As Object, ByVal args As ExtenderArgs) As Object
            Dim dimensionType As String = args.CustomSubString1
            Dim destinationBlobUrl As String = args.CustomSubString2

            Try
                Dim xml As String = BuildDimensionXml(si, dimensionType)
                UploadBlob(destinationBlobUrl, xml)
                Return True
            Catch ex As Exception
                ' On failure, still write a small error payload so dimbuilder's poll
                ' doesn't hang waiting for a file that will never arrive.
                Try
                    UploadBlob(destinationBlobUrl, $"<error>{ex.Message}</error>")
                Catch
                    ' Swallow secondary failure -- the sequence status itself will show failed.
                End Try
                Throw
            End Try
        End Function

        Private Function BuildDimensionXml(si As SessionInfo, dimensionType As String) As String
            Dim sb As New System.Text.StringBuilder()
            sb.AppendLine("<?xml version=""1.0"" encoding=""utf-8""?>")
            sb.AppendLine("<OneStreamXF version=""9.2.0.18004"">")
            sb.AppendLine("  <metadataRoot>")
            sb.AppendLine("    <dimensions>")
            sb.AppendLine($"      <dimension type=""{dimensionType}"" name=""{dimensionType}"">")
            sb.AppendLine("        <members>")

            ' PLACEHOLDER -- replace with the real BRApi.Metadata call that lists current
            ' members for this dimension type, e.g. BRApi.Metadata.GetMembers(si, dimensionType).
            Dim members = BRApi.Metadata.GetMembers(si, dimensionType)
            For Each m In members
                sb.AppendLine($"          <member name=""{XmlEscape(m.Name)}"" description=""{XmlEscape(m.Description)}"">")
                sb.AppendLine("            <properties>")
                For Each prop In m.Properties
                    sb.AppendLine($"              <property name=""{XmlEscape(prop.Key)}"" value=""{XmlEscape(prop.Value)}"" />")
                Next
                sb.AppendLine("            </properties>")
                sb.AppendLine("          </member>")
            Next

            sb.AppendLine("        </members>")
            sb.AppendLine("        <relationships>")

            ' PLACEHOLDER -- replace with the real BRApi.Metadata call that lists current
            ' relationships for this dimension type, e.g. BRApi.Metadata.GetRelationships(si, dimensionType).
            Dim relationships = BRApi.Metadata.GetRelationships(si, dimensionType)
            For Each r In relationships
                sb.AppendLine($"          <relationship parent=""{XmlEscape(r.ParentKey)}"" child=""{XmlEscape(r.ChildKey)}"" aggregationWeight=""{r.AggregationWeight}"" />")
            Next

            sb.AppendLine("        </relationships>")
            sb.AppendLine("      </dimension>")
            sb.AppendLine("    </dimensions>")
            sb.AppendLine("  </metadataRoot>")
            sb.AppendLine("</OneStreamXF>")

            Return sb.ToString()
        End Function

        Private Function XmlEscape(value As String) As String
            If value Is Nothing Then Return ""
            Return value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("""", "&quot;")
        End Function

        Private Sub UploadBlob(sasUrl As String, content As String)
            Using client As New System.Net.Http.HttpClient()
                Dim body As New System.Net.Http.StringContent(content, System.Text.Encoding.UTF8, "application/xml")
                body.Headers.Add("x-ms-blob-type", "BlockBlob")
                Dim response = client.PutAsync(sasUrl, body).GetAwaiter().GetResult()
                response.EnsureSuccessStatusCode()
            End Using
        End Sub

    End Class

End Namespace
