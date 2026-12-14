$dest = Join-Path $env:TEMP 'dbppt'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Expand-Archive -Path 'C:\Users\SreeKarthikeyaKammil\Downloads\Dimbuilder Presentation.pptx' -DestinationPath $dest -Force
$slides = Get-ChildItem (Join-Path $dest 'ppt\slides') -Filter 'slide*.xml' | Sort-Object { [int]([regex]::Match($_.Name,'\d+').Value) }
foreach ($s in $slides) {
    $content = Get-Content $s.FullName -Raw
    $texts = [regex]::Matches($content, '<a:t>(.*?)</a:t>') | ForEach-Object { $_.Groups[1].Value }
    Write-Output "=== $($s.Name) ==="
    $texts -join " | "
    Write-Output ""
}
