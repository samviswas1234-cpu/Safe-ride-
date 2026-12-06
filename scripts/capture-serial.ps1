# Records SafeRide ESP32 serial output to a JSON-lines file for scripts/device-test.ts.
# Opening the port resets the ESP32 (a clean RTS pulse is sent), so the capture starts with the boot line.
# Close the Arduino IDE Serial Monitor first: only one program can hold the port.
#
#   .\scripts\capture-serial.ps1 -Port COM4 -Readings 50
param(
  [string]$Port = "COM4",
  [int]$Readings = 50,          # stop after this many gps/status lines following "boot" (diag/config lines not counted)
  [int]$TimeoutSeconds = 300,   # or after this long, whichever comes first
  [string]$Out = ".saferide/capture.jsonl"
)

New-Item -ItemType Directory -Force (Split-Path $Out) | Out-Null
$p = New-Object System.IO.Ports.SerialPort $Port, 115200, 'None', 8, 'One'
$p.DtrEnable = $false; $p.RtsEnable = $false; $p.ReadTimeout = 20; $p.NewLine = "`n"
try { $p.Open() } catch { Write-Error "Could not open ${Port}: $($_.Exception.Message) (is another program using it?)"; exit 1 }
$p.RtsEnable = $true; Start-Sleep -Milliseconds 120; $p.RtsEnable = $false   # clean hard reset (RTS low pulls EN low)

$t0 = Get-Date; $rows = New-Object System.Collections.Generic.List[string]; $after = 0
try {
  while (((Get-Date) - $t0).TotalSeconds -lt $TimeoutSeconds -and $after -lt $Readings) {
    try {
      $line = $p.ReadLine().TrimEnd("`r")
      $ms = [int]((Get-Date) - $t0).TotalMilliseconds
      $rows.Add((@{ t_ms = $ms; line = $line } | ConvertTo-Json -Compress))
      # diag, config and cloud status lines are not readings: do not count them toward -Readings.
      if ($line -notmatch '"type":"(diag|config)"' -and $line -notmatch '"status":"(wifi_|upload_|auth_|event_)' -and ($rows.Count -gt 1 -or $line -notmatch '"status":"boot"')) { $after++ }
      Write-Host ("{0,6} ms  {1}" -f $ms, $line)
    } catch [System.TimeoutException] {}
  }
} finally { $p.Close() }

[System.IO.File]::WriteAllLines((Resolve-Path -LiteralPath (Split-Path $Out)).Path + "\" + (Split-Path $Out -Leaf), $rows)
Write-Host "Saved $($rows.Count) lines to $Out"
