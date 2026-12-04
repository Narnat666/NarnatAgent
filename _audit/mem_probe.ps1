$ErrorActionPreference = 'SilentlyContinue'
$root = 'd:\desktop\NarnatAgent'
function Tree($pid0) {
  $all = Get-CimInstance Win32_Process -Filter "Name='narnat.exe'"
  $res = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.ArrayList
  [void]$queue.Add($pid0)
  while ($queue.Count -gt 0) {
    $cur = $queue[0]; $queue.RemoveAt(0)
    foreach ($a in $all) {
      if ($a.ParentProcessId -eq $cur) { [void]$res.Add($a.ProcessId); [void]$queue.Add($a.ProcessId) }
    }
  }
  return $res
}
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "$root\dist\narnat.exe"
$psi.Arguments = '--rpc'
$psi.WorkingDirectory = $root
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.UseShellExecute = $false
$p = [System.Diagnostics.Process]::Start($psi)
Start-Sleep -Seconds 8
$kids = Tree $p.Id
$total = 0
$p.Refresh()
if (-not $p.HasExited) { $m = [math]::Round($p.WorkingSet64 / 1MB); $total += $m; Write-Output ("launcher pid={0} ws={1}MB" -f $p.Id, $m) }
foreach ($k in $kids) {
  $q = Get-Process -Id $k
  $m = [math]::Round($q.WorkingSet64 / 1MB)
  $total += $m
  Write-Output ("  child pid={0} ws={1}MB" -f $k, $m)
}
Write-Output ("TOTAL ws = {0}MB" -f $total)
if (-not $p.HasExited) { $p.Kill() }
foreach ($k in $kids) { Stop-Process -Id $k -Force }
Start-Sleep -Milliseconds 800
$left = Get-Process -Name narnat | Measure-Object
Write-Output ("leftover narnat processes: " + $left.Count)
