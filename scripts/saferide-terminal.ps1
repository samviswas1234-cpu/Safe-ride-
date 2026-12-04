#requires -Version 7
<#
Interactive serial terminal for the SafeRide ESP32 (firmware 2.0.0+).

  .\scripts\saferide-terminal.ps1 -Port COM4
  .\scripts\saferide-terminal.ps1 -Port COM4 -Send "crash()","cancel()" -Seconds 5

Every device line is printed with a timestamp, colour coded:
  crash events red, acks green (ok) / yellow (error), diag cyan, config blue, gps white
  (with a short summary), everything else gray. Type device commands (crash(), sim(40),
  help(), config, interval 10 ...) at the prompt; they are sent terminated by "\n".
  Cloud commands: ssid <name>, pass <password>, token <64 hex>, url <https://...convex.site>,
  cloud on|off, interval <10..3600>, config, forget. Do not use :log while typing passwords
  or tokens (it records device output only, but prefer scripts/provision-esp32.ps1 for secrets).
Local commands: :quit  :help  :log <file>  (append raw device lines to a file)

Opening the port resets the ESP32 (the script pulses a clean hard reset; pass -NoReset to
skip it), so the terminal waits for the boot line (max 10 s)
before sending anything. Close gps.html / the Arduino Serial Monitor first: only
one program can hold the port. Non-interactive mode (-Send) never reads the keyboard.
#>
param(
  [string]$Port = "COM4",
  [string[]]$Send,          # non-interactive: send these commands, print for -Seconds, exit
  [int]$Seconds = 5,
  [switch]$NoReset,         # do not pulse the ESP32 reset line when opening the port
  [string]$Log              # optional file to append raw lines to
)

$ErrorActionPreference = 'Stop'
$inv = [Globalization.CultureInfo]::InvariantCulture

$sp = New-Object System.IO.Ports.SerialPort $Port, 115200, 'None', 8, 'One'
$sp.DtrEnable = $false     # DTR low keeps GPIO0 high so the board boots the app
$sp.RtsEnable = $false
$sp.NewLine = "`n"
$sp.ReadTimeout = 50
try { $sp.Open() } catch {
  Write-Error "Could not open ${Port}: $($_.Exception.Message) (is another program using it?)"
  exit 1
}
if (-not $NoReset) {
  $sp.RtsEnable = $true      # RTS low pulls EN low: clean hard reset (esptool style)
  Start-Sleep -Milliseconds 120
  $sp.RtsEnable = $false
}

$script:rx = ''              # partial incoming line
$script:logFile = $Log
$script:bootSeen = $false
$script:typed = ''           # current input line (interactive)
$script:interactive = (-not $Send)
$script:promptShown = $false

function Get-Summary($o) {
  switch ($o.type) {
    'gps' {
      $v = if ($null -ne $o.sats_view) { $o.sats_view } else { '?' }
      $s = if ($null -ne $o.satellites) { $o.satellites } else { '?' }
      $sim = if ($o.sim) { ' [SIM]' } else { '' }
      if ($o.fix) {
        $spd = if ($null -ne $o.speed_kmph) { ([double]$o.speed_kmph).ToString('0.0', $inv) } else { '?' }
        return ("GPS fix {0},{1} {2} km/h sats {3}/{4}{5}" -f ([double]$o.lat).ToString('0.00000', $inv), ([double]$o.lon).ToString('0.00000', $inv), $spd, $s, $v, $sim)
      }
      return "GPS searching sats $s/$v$sim"
    }
    'event' {
      if ($o.event -eq 'crash') {
        return "CRASH #$($o.id) source=$($o.source) before=$($o.speed_before) after=$($o.speed_after) peak_g=$($o.peak_g) at $($o.lat),$($o.lon)"
      }
      return "$($o.event) #$($o.id)"
    }
    'ack' {
      if ($o.ok) { $t = "ack $($o.cmd) ok"; if ($o.info) { $t += " - $($o.info)" }; return $t }
      return "ack $($o.cmd) FAILED: $($o.error)"
    }
    'diag' {
      $t = "diag $($o.event) oled=$($o.oled) imu=$($o.imu) gps_ok=$($o.gps_ok) gps_bad=$($o.gps_bad) up=$($o.uptime_s)s ram=$($o.free_ram)"
      if ($null -ne $o.wifi) {
        $t += " wifi=$($o.wifi)"
        if ($null -ne $o.rssi) { $t += " rssi=$($o.rssi)" }
        $t += " cloud=$($o.cloud) up_ok=$($o.uploads_ok) up_fail=$($o.uploads_failed) http=$(if ($null -ne $o.last_http) { $o.last_http } else { '-' })"
      }
      if ($null -ne $o.i2c_err) { $t += " i2c_err=$($o.i2c_err)" }
      return $t
    }
    'status' {
      $t = "status $($o.status)"
      if ($null -ne $o.http) { $t += " (HTTP $($o.http))" }
      return $t
    }
    'config' {
      return "config ssid='$($o.ssid)' url=$($o.url) interval=$($o.interval)s cloud=$($o.cloud) token_set=$($o.token_set) pass_set=$($o.pass_set)"
    }
  }
  return $null
}

function Get-Color($o) {
  switch ($o.type) {
    'event' { return 'Red' }
    'ack'   { if ($o.ok) { return 'Green' } else { return 'Yellow' } }
    'diag'  { return 'Cyan' }
    'gps'   { return 'White' }
    'status' { return 'Magenta' }
    'config' { return 'Blue' }
  }
  return 'DarkGray'
}

function Write-Line([string]$text, [string]$color) {
  if ($script:interactive -and $script:promptShown) {
    # wipe the prompt line, print, then redraw the prompt below
    [Console]::Write("`r" + (' ' * ([Console]::BufferWidth - 1)) + "`r")
  }
  Write-Host $text -ForegroundColor $color
  if ($script:interactive -and $script:promptShown) { [Console]::Write('> ' + $script:typed) }
}

function Handle-DeviceLine([string]$line) {
  if ($script:logFile) { Add-Content -LiteralPath $script:logFile -Value $line }
  $ts = (Get-Date).ToString('HH:mm:ss.fff')
  $o = $null
  if ($line.StartsWith('{')) { try { $o = $line | ConvertFrom-Json } catch { $o = $null } }
  if ($o) {
    if ($o.type -eq 'status' -and $o.status -eq 'boot') { $script:bootSeen = $true }
    $sum = Get-Summary $o
    $text = "$ts  $sum"
    Write-Line $text (Get-Color $o)
  } else {
    Write-Line "$ts  $line" 'DarkGray'
  }
}

function Pump {
  # Non-blocking: drain whatever has arrived and split into lines.
  if ($sp.BytesToRead -le 0) { return }
  $script:rx += $sp.ReadExisting()
  while (($i = $script:rx.IndexOf("`n")) -ge 0) {
    $line = $script:rx.Substring(0, $i).TrimEnd("`r")
    $script:rx = $script:rx.Substring($i + 1)
    if ($line.Length -gt 0) { Handle-DeviceLine $line }
  }
}

function Wait-Boot([int]$ms) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $ms -and -not $script:bootSeen) { Pump; Start-Sleep -Milliseconds 10 }
  if (-not $script:bootSeen) { Write-Host '(no boot line seen; sending anyway)' -ForegroundColor Yellow }
}

function Send-Cmd([string]$cmd) {
  $sp.Write($cmd + "`n")
}

function Show-Help {
  Write-Host 'Device commands: help() status() diag() crash() cancel() sim(speed) sim(lat,lon,speed) sim(off) selftest()' -ForegroundColor Gray
  Write-Host 'Cloud commands:  config  forget  ssid <name>  pass <pw>  token <hex>  url <https://...>  cloud on|off  interval <10-3600>' -ForegroundColor Gray
  Write-Host 'Local commands:  :quit  :help  :log <file>' -ForegroundColor Gray
}

try {
  Write-Host "Connected to $Port (115200). Waiting for boot line..." -ForegroundColor Gray
  Wait-Boot 10000

  if ($Send) {
    foreach ($c in $Send) {
      Write-Host ("{0}  > {1}" -f (Get-Date).ToString('HH:mm:ss.fff'), $c) -ForegroundColor Gray
      Send-Cmd $c
      $sw = [Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt 300) { Pump; Start-Sleep -Milliseconds 10 }
    }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt ($Seconds * 1000)) { Pump; Start-Sleep -Milliseconds 10 }
  } else {
    Show-Help
    $script:promptShown = $true
    [Console]::Write('> ')
    $quit = $false
    while (-not $quit) {
      Pump
      while ([Console]::KeyAvailable) {
        $k = [Console]::ReadKey($true)
        if ($k.Key -eq 'Enter') {
          $cmd = $script:typed.Trim()
          $script:typed = ''
          [Console]::WriteLine()
          $script:promptShown = $false
          if ($cmd -eq ':quit') { $quit = $true; break }
          elseif ($cmd -eq ':help') { Show-Help }
          elseif ($cmd -like ':log*') {
            $f = $cmd.Substring(4).Trim()
            if ($f) { $script:logFile = $f; Write-Host "logging raw lines to $f" -ForegroundColor Gray }
            else { Write-Host 'usage: :log <file>' -ForegroundColor Yellow }
          }
          elseif ($cmd.StartsWith(':')) { Write-Host "unknown local command $cmd (try :help)" -ForegroundColor Yellow }
          elseif ($cmd) { Send-Cmd $cmd }
          $script:promptShown = $true
          [Console]::Write('> ')
        }
        elseif ($k.Key -eq 'Backspace') {
          if ($script:typed.Length -gt 0) {
            $script:typed = $script:typed.Substring(0, $script:typed.Length - 1)
            [Console]::Write("`b `b")
          }
        }
        elseif ($k.KeyChar -ge ' ') {
          $script:typed += $k.KeyChar
          [Console]::Write($k.KeyChar)
        }
      }
      Start-Sleep -Milliseconds 10
    }
  }
} finally {
  if ($sp.IsOpen) { $sp.Close() }
}
