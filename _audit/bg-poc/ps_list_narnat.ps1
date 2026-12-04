$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "Name='narnat.exe'" | ForEach-Object {
  $ws = [math]::Round($_.WorkingSetSize / 1MB, 1)
  $cl = $_.CommandLine
  if ($cl -and $cl.Length -gt 160) { $cl = $cl.Substring(0, 160) }
  "{0}|{1}|{2}MB|{3}|{4}" -f $_.ProcessId, $_.ParentProcessId, $ws, $_.CreationDate, $cl
}
