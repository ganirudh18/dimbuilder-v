$ErrorActionPreference = 'Stop'
$b = "http://127.0.0.1:8787"
$login = Invoke-RestMethod -Method Post "$b/api/auth/login" -ContentType 'application/json' -Body '{"email":"naga@dimbuilder.local","password":"1234567890"}'
$H = @{ Authorization = "Bearer $($login.accessToken)" }
$results = @()
function Step($label, [scriptblock]$sb) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { $r = & $sb; $script:results += ("OK   {0,-30} {1,7}ms" -f $label, $sw.ElapsedMilliseconds); return $r }
  catch { $script:results += ("FAIL {0,-30} {1,7}ms  {2}" -f $label, $sw.ElapsedMilliseconds, $_.Exception.Message); return $null }
}
$proj = Step "create project" { Invoke-RestMethod -Method Post "$b/api/projects" -Headers $H -ContentType 'application/json' -Body '{"name":"SF Smoke Test"}' }
$projectId = $proj.id
$dims = Step "list dimensions" { Invoke-RestMethod "$b/api/projects/$projectId/dimensions" -Headers $H }
$dim = @($dims)[0]
$mem = Step "add member" { Invoke-RestMethod -Method Post "$b/api/projects/$projectId/dimensions/$($dim.id)/members" -Headers $H -ContentType 'application/json' -Body '{"memberKey":"SF_Smoke_Member","properties":{"Description":"smoke"}}' }
$memberId = if ($mem.member) { $mem.member.id } else { $mem.id }
Step "edit member" { Invoke-RestMethod -Method Patch "$b/api/projects/$projectId/members/$memberId" -Headers $H -ContentType 'application/json' -Body '{"description":"Edited on Snowflake"}' } | Out-Null
Step "run validation" { Invoke-RestMethod -Method Post "$b/api/validation/$projectId/run" -Headers $H -ContentType 'application/json' -Body '{}' } | Out-Null
$xml = Step "export XML" { (Invoke-WebRequest -UseBasicParsing "$b/api/export/$projectId/xml" -Headers $H).Content }
$results += "     XML has member: $([string]$xml -match 'SF_Smoke_Member')  XML has edit: $([string]$xml -match 'Edited on Snowflake')"
Step "export XLSX" { (Invoke-WebRequest -UseBasicParsing "$b/api/export/$projectId/xlsx" -Headers $H).StatusCode } | Out-Null
Step "export JSON" { (Invoke-WebRequest -UseBasicParsing "$b/api/export/$projectId/json" -Headers $H).StatusCode } | Out-Null
Step "audit log" { Invoke-RestMethod "$b/api/projects/$projectId/audit-log" -Headers $H } | Out-Null
Step "delete project (cascade)" { Invoke-RestMethod -Method Delete "$b/api/projects/$projectId" -Headers $H } | Out-Null
$results
"member write response keys: " + (($mem | Get-Member -MemberType NoteProperty | ForEach-Object Name) -join ',')
