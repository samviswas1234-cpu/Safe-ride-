#requires -Version 7
<#
Provisions a SafeRide ESP32 board for cloud uploads over its USB serial port: a fresh device
upload token, the Convex site URL, `cloud on`, and (only if -Ssid is given) the Wi-Fi name and
password.

  .\scripts\provision-esp32.ps1 -Port COM5                       # ESP32-CAM: token, url, cloud on
  .\scripts\provision-esp32.ps1 -Port COM5 -Ssid "MyWifi"        # ... plus Wi-Fi (asks for the password)
  .\scripts\provision-esp32.ps1 -Port COM5 -Board devkit -Ssid "MyWifi" -DeviceCode SR-DEMO-001 -Prod

  -Port        serial port of the board (required)
  -Board       cam (default): the ESP32-CAM, expects "SafeRide-CAM" in the boot line. The phone
               app can hand it the hotspot over BLE later, so -Ssid is optional (without an SSID
               the device reports wifi "no_ssid" and waits).
               devkit: the archived ESP32 DevKit firmware (2.x), expects "SafeRide-ESP32".
  -Ssid        Wi-Fi network name (optional); when given, the password is asked for with a hidden
               prompt (leave it empty for an open network). Without it, ssid/pass are not sent.
  -DeviceCode  device to issue the token for (default SR-DEMO-001; must already exist in Convex)
  -Prod        issue the token on the production deployment (default: the dev deployment)
  -SiteUrl     the deployment's .convex.site URL (default: CONVEX_SITE_URL from .env.local at the
               repo root). Use the production site URL together with -Prod.

What it does: runs scripts/issue-device-token.ts (Convex CLI, admin:issueDeviceToken, which
revokes the device's previous token), opens the port, sends token / url / `cloud on` (and ssid /
pass when -Ssid is given), checks each ack, then prints the device's `config` line and its Wi-Fi/cloud state.

The token and the Wi-Fi password are never printed or logged; the commands are sent to the
device without being echoed. The device stores them in its flash (NVS) and never sends them back
(`config` only reports token_set / pass_set).

IMPORTANT: a token alone is not enough. The device must also be PAIRED to an account (claim code,
see convex/README.md) before uploads are accepted; until then the server answers 403 and the
device reports cloud "auth_failed" with last_http 403. Pair it from the app or with
scripts/setup-account.ts.

Opening the port resets most ESP32 boards (DTR/RTS). On the ESP32-CAM the USB-serial adapter shares
U0R/U0T with the UNO link: unplug the UNO's D1 wire while provisioning.

Opening the port resets most ESP32 DevKits (DTR/RTS). The script pulses a clean hard reset so
the board boots the application, then waits for the boot line. Close the Arduino Serial Monitor
and scripts/saferide-terminal.ps1 first: only one program can hold the port.
#>
param(
  [Parameter(Mandatory)][string]$Port,
  [string]$DeviceCode = 'SR-DEMO-001',
  [ValidateSet('cam', 'devkit')][string]$Board = 'cam',
  [string]$Ssid,
  [switch]$Prod,
  [string]$SiteUrl
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$expectDevice = if ($Board -eq 'cam') { 'SafeRide-CAM' } else { 'SafeRide-ESP32' }

# ---- site URL ---------------------------------------------------------------
if (-not $SiteUrl) {
  $envFile = Join-Path $root '.env.local'
  if (Test-Path $envFile) {
    $m = Select-String -Path $envFile -Pattern '^\s*CONVEX_SITE_URL\s*=\s*["'']?([^"''\s#]+)' | Select-Object -First 1
    if ($m) { $SiteUrl = $m.Matches[0].Groups[1].Value }
  }
}
if (-not $SiteUrl) { Write-Error 'No site URL: pass -SiteUrl https://<name>.convex.site or set CONVEX_SITE_URL in .env.local.'; exit 1 }
$SiteUrl = $SiteUrl.TrimEnd('/')
if ($SiteUrl -notlike 'https://*') {
  Write-Error "The site URL must start with https:// (got '$SiteUrl'). The ESP32 only talks TLS to the cloud. Pass -SiteUrl with the deployment's https://<name>.convex.site address."
  exit 1
}
if ($SiteUrl.Length -gt 95) { Write-Error 'Site URL is longer than the 95 characters the device accepts.'; exit 1 }
if ($Ssid.Length -gt 32) { Write-Error 'The SSID is longer than 32 characters.'; exit 1 }

# ---- Wi-Fi password (hidden) -----------------------------------------------
$secure = $null
$wifiPass = ''
if ($Ssid) {
  $secure = Read-Host -AsSecureString -Prompt "Wi-Fi password for '$Ssid' (empty = open network)"
  $wifiPass = [System.Net.NetworkCredential]::new('', $secure).Password
  if ($wifiPass.Length -gt 63) { Write-Error 'The Wi-Fi password is longer than 63 characters.'; exit 1 }
}

# ---- fresh upload token -----------------------------------------------------
Write-Host "Issuing a new upload token for $DeviceCode ($(if ($Prod) { 'production' } else { 'dev' }) deployment)..." -ForegroundColor Gray
$nodeArgs = @((Join-Path $PSScriptRoot 'issue-device-token.ts'), '--device-code', $DeviceCode)
if ($Prod) { $nodeArgs += '--prod' }
$errFile = New-TemporaryFile
try {
  $tokenOut = & node @nodeArgs 2>$errFile
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    Write-Host (Get-Content -Raw $errFile) -ForegroundColor Red
    Write-Error 'Could not issue a token.'
    exit 1
  }
} finally { Remove-Item $errFile -Force -ErrorAction SilentlyContinue }
$token = ([string]($tokenOut | Select-Object -Last 1)).Trim()
if ($token -notmatch '^[0-9a-f]{64}$') { Write-Error 'The token script did not return a valid token.'; exit 1 }
Write-Host 'Token issued (not shown).' -ForegroundColor Gray

# ---- serial ------------------------------------------------------------------
$sw = [Diagnostics.Stopwatch]::StartNew()
$script:rx = ''
$script:lines = [Collections.Generic.List[object]]::new()

$sp = [IO.Ports.SerialPort]::new($Port, 115200, 'None', 8, 'One')
$sp.NewLine = "`n"
$sp.DtrEnable = $false
$sp.RtsEnable = $false
try { $sp.Open() } catch {
  Write-Error "Could not open ${Port}: $($_.Exception.Message) (is another program using it?)"
  exit 1
}

function Pump {
  if ($sp.BytesToRead -le 0) { return }
  $script:rx += $sp.ReadExisting()
  while (($i = $script:rx.IndexOf("`n")) -ge 0) {
    $raw = $script:rx.Substring(0, $i).TrimEnd("`r")
    $script:rx = $script:rx.Substring($i + 1)
    if ($raw.Length -eq 0) { continue }
    $o = $null
    if ($raw.StartsWith('{')) { try { $o = $raw | ConvertFrom-Json } catch { $o = $null } }
    $script:lines.Add([pscustomobject]@{ raw = $raw; o = $o })
  }
}

# Returns the first parsed line after $from matching $pred, or $null on timeout.
function Wait-Line([int]$from, [scriptblock]$pred, [int]$ms) {
  $deadline = $sw.ElapsedMilliseconds + $ms
  $pos = $from
  while ($true) {
    Pump
    while ($pos -lt $script:lines.Count) {
      $l = $script:lines[$pos]; $pos++
      if ($l.o -and (& $pred $l.o)) { return $l }
    }
    if ($sw.ElapsedMilliseconds -ge $deadline) { return $null }
    Start-Sleep -Milliseconds 10
  }
}

# Sends one command line without ever printing it (it may carry a secret) and requires ok:true.
function Send-Checked([string]$label, [string]$cmdWord, [string]$line) {
  Pump
  $mark = $script:lines.Count
  $sp.Write($line + "`n")
  $a = Wait-Line $mark { param($o) $o.type -eq 'ack' -and $o.cmd -eq $cmdWord } 3000
  if (-not $a) { throw "no ack for '$label' within 3 s" }
  if (-not $a.o.ok) { throw "'$label' was rejected by the device: $($a.o.error)" }
  Write-Host ("  {0,-9} ok" -f $label) -ForegroundColor Green
}

try {
  # Clean hard reset (esptool style): RTS low pulls EN low, DTR stays low so GPIO0 stays high.
  $sp.RtsEnable = $true
  Start-Sleep -Milliseconds 120
  $sp.RtsEnable = $false
  Write-Host "Opened $Port, waiting for the boot line..." -ForegroundColor Gray
  $boot = Wait-Line 0 { param($o) $o.type -eq 'status' -and $o.status -eq 'boot' } 10000
  if (-not $boot) { Write-Host '(no boot line seen; sending anyway)' -ForegroundColor Yellow }
  elseif ($boot.o.device -ne $expectDevice) { throw "Unexpected device '$($boot.o.device)', expected '$expectDevice' (-Board $Board): is this the right board and firmware?" }
  Start-Sleep -Milliseconds $(if ($Board -eq 'cam') { 1000 } else { 2500 })    # the DevKit's boot OLED self-test keeps its loop busy for ~2 s

  Write-Host 'Sending configuration:' -ForegroundColor Gray
  if ($Ssid) {
    Send-Checked 'ssid' 'ssid' ("ssid " + $Ssid)
    Send-Checked 'pass' 'pass' $(if ($wifiPass.Length -gt 0) { "pass " + $wifiPass } else { 'pass' })
  }
  Send-Checked 'token' 'token' ("token " + $token)
  Send-Checked 'url' 'url' ("url " + $SiteUrl)
  Send-Checked 'cloud on' 'cloud' 'cloud on'

  Pump
  $mark = $script:lines.Count
  $sp.Write("config`n")
  $c = Wait-Line $mark { param($o) $o.type -eq 'config' } 3000
  if (-not $c) { throw 'no config line from the device' }
  Write-Host 'Device config:' -ForegroundColor Gray
  Write-Host "  $($c.raw)"
  if (-not $c.o.token_set -or $c.o.cloud -ne 'on') { throw 'config does not show the token saved and cloud on' }

  if (-not $Ssid) {
    Write-Host 'No -Ssid given: Wi-Fi not configured. The device waits (wifi "no_ssid") until the phone app hands it the hotspot over BLE, or re-run with -Ssid.' -ForegroundColor Yellow
  }
  Write-Host 'Waiting 15 s for Wi-Fi and the first upload...' -ForegroundColor Gray
  Start-Sleep -Seconds 15
  Pump
  $mark = $script:lines.Count
  $sp.Write("diag`n")
  $d = Wait-Line $mark { param($o) $o.type -eq 'diag' -and $o.event -eq 'request' } 3000
  if ($d) {
    $o = $d.o
    Write-Host ("State: wifi={0} rssi={1} cloud={2} uploads_ok={3} uploads_failed={4} last_http={5}" -f $o.wifi, $o.rssi, $o.cloud, $o.uploads_ok, $o.uploads_failed, $o.last_http)
    if ($o.cloud -eq 'auth_failed' -or $o.last_http -in 401, 403) {
      Write-Host "The device is configured but the server refuses its uploads (HTTP $($o.last_http)). 403 means the device is not paired yet: claim it with its pairing code. 401 means the token was revoked or is wrong." -ForegroundColor Yellow
    } elseif ($o.wifi -eq 'no_ssid') {
      Write-Host 'No Wi-Fi network configured yet (expected without -Ssid).' -ForegroundColor Yellow
    } elseif ($o.wifi -ne 'connected') {
      Write-Host 'Not connected to Wi-Fi yet: check the SSID/password (re-run this script) or wait a little; the device keeps retrying.' -ForegroundColor Yellow
    }
  }
  Write-Host 'Done. Remember: the device must also be paired (claim code) before uploads are accepted.' -ForegroundColor Cyan
} finally {
  if ($sp.IsOpen) { $sp.Close() }
  $wifiPass = $null; $token = $null; $secure = $null
}
