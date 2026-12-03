#requires -Version 7
<#
Automated on-device test suite for the SafeRide UNO firmware 1.2.0.

  .\scripts\device-suite.ps1 -Port COM4

Opens the port (this resets the UNO), waits for the boot line, then runs every test
below, sending commands and asserting on the parsed JSON lines. Prints
PASS/FAIL/WARN per test and a summary, writes the raw serial log plus results to
.saferide\suite-<timestamp>.log, and exits 1 if any test failed. Takes about 2 minutes
(the cooldown/alert-expiry test waits 31 s; use -SkipSlow to skip it).

Close gps.html / the Arduino Serial Monitor first: only one program can hold the port.
Real-GPS tests need the GPS wired and sending (a fix is NOT required). Impact detection
(MPU-6050) and the OLED alert/SIM screens cannot be asserted from serial: see the notes
printed at the end.
#>
param(
  [string]$Port = "COM4",
  [string]$ExpectFw = "1.2.0",
  [switch]$SkipSlow
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$outDir = Join-Path $root '.saferide'
New-Item -ItemType Directory -Force $outDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logPath = Join-Path $outDir "suite-$stamp.log"
$logW = [IO.StreamWriter]::new($logPath, $false, [Text.UTF8Encoding]::new($false))
$logW.AutoFlush = $true

$sw = [Diagnostics.Stopwatch]::StartNew()
$script:lines = [Collections.Generic.List[object]]::new()
$script:rx = ''
$script:lastCrashMs = $null
$script:results = [Collections.Generic.List[object]]::new()
$script:warns = [Collections.Generic.List[string]]::new()

function Log([string]$s) { $logW.WriteLine(("[+{0,7}ms] {1}" -f $sw.ElapsedMilliseconds, $s)) }

$sp = [IO.Ports.SerialPort]::new($Port, 115200, 'None', 8, 'One')
$sp.DtrEnable = $true
$sp.NewLine = "`n"
try { $sp.Open() } catch {
  Write-Error "Could not open ${Port}: $($_.Exception.Message) (is another program using it?)"
  exit 1
}

# ------------------------------------------------------------ plumbing ---
function Pump {
  if ($sp.BytesToRead -le 0) { return }
  $script:rx += $sp.ReadExisting()
  while (($i = $script:rx.IndexOf("`n")) -ge 0) {
    $raw = $script:rx.Substring(0, $i).TrimEnd("`r")
    $script:rx = $script:rx.Substring($i + 1)
    if ($raw.Length -eq 0) { continue }
    $o = $null
    if ($raw.StartsWith('{')) { try { $o = $raw | ConvertFrom-Json } catch { $o = $null } }
    $script:lines.Add([pscustomobject]@{ idx = $script:lines.Count; t = $sw.ElapsedMilliseconds; raw = $raw; o = $o })
    Log "RX $raw"
    if ($o -and $o.type -eq 'event' -and $o.event -eq 'crash') { $script:lastCrashMs = $sw.ElapsedMilliseconds }
  }
}

function Delay([int]$ms) {
  $end = $sw.ElapsedMilliseconds + $ms
  while ($sw.ElapsedMilliseconds -lt $end) { Pump; Start-Sleep -Milliseconds 5 }
}

# Returns the line index to search from (everything that arrives after this call).
function Send-Cmd([string]$cmd, [string]$term = "`n") {
  Pump
  $m = $script:lines.Count
  Log "TX $cmd"
  $sp.Write($cmd + $term)
  return $m
}

function Wait-For([int]$from, [scriptblock]$pred, [int]$ms) {
  $deadline = $sw.ElapsedMilliseconds + $ms
  $pos = $from
  while ($true) {
    Pump
    while ($pos -lt $script:lines.Count) {
      $l = $script:lines[$pos]; $pos++
      if ($l.o -and (& $pred $l.o)) { return $l }
    }
    if ($sw.ElapsedMilliseconds -ge $deadline) { return $null }
    Start-Sleep -Milliseconds 5
  }
}

# Collect up to $n matching lines (stops at the timeout).
function Wait-N([int]$from, [scriptblock]$pred, [int]$n, [int]$ms) {
  $got = @()
  $deadline = $sw.ElapsedMilliseconds + $ms
  while ($got.Count -lt $n) {
    $left = $deadline - $sw.ElapsedMilliseconds
    if ($left -le 0) { break }
    $l = Wait-For $from $pred $left
    if (-not $l) { break }
    $got += $l
    $from = $l.idx + 1
  }
  return $got
}

function Has($o, [string]$k) { return [bool]($o.PSObject.Properties.Name -contains $k) }
function IsNum($v) { return ($v -is [int] -or $v -is [long] -or $v -is [double] -or $v -is [decimal]) }
function Near($a, $b, [double]$tol) { return (IsNum $a) -and ([math]::Abs([double]$a - [double]$b) -le $tol) }
function Assert($cond, [string]$why) { if (-not $cond) { throw $why } }
function Warn([string]$why) { $script:warns.Add($why) }

function AckP([string]$name) { return { param($o) $o.type -eq 'ack' -and $o.cmd -eq $name }.GetNewClosure() }
function EventP([string]$ev) { return { param($o) $o.type -eq 'event' -and $o.event -eq $ev }.GetNewClosure() }
function DiagP([string]$ev) { return { param($o) $o.type -eq 'diag' -and $o.event -eq $ev }.GetNewClosure() }
$GpsP = { param($o) $o.type -eq 'gps' }
$SimGpsP = { param($o) $o.type -eq 'gps' -and $o.sim -eq $true }

# Expect an ack for $name after mark $m; returns the line.
function Expect-Ack([int]$m, [string]$name, [bool]$ok, [string]$err = $null, [int]$ms = 1500) {
  $a = Wait-For $m (AckP $name) $ms
  if (-not $a) { throw "no ack for $name within ${ms} ms" }
  if ($a.o.ok -ne $ok) { throw "ack for $name had ok=$($a.o.ok): $($a.raw)" }
  if ($err -and $a.o.error -ne $err) { throw "ack for $name error '$($a.o.error)', expected '$err'" }
  return $a
}

# Send a command and require a successful ack; returns the mark taken BEFORE the send.
function Do-Cmd([string]$cmd, [string]$name) {
  $m = Send-Cmd $cmd
  [void](Expect-Ack $m $name $true)
  return $m
}

function Cleanup {
  $m = Send-Cmd 'sim(off)'; [void](Wait-For $m (AckP 'sim') 1500)
  $m = Send-Cmd 'cancel()'; [void](Wait-For $m (AckP 'cancel') 1500)
  Delay 150
}

# A crash starts a 30 s cooldown on the device; wait it out before a test that needs a clean detector.
function Wait-Cooldown {
  if ($null -eq $script:lastCrashMs) { return }
  $remain = 31000 - ($sw.ElapsedMilliseconds - $script:lastCrashMs)
  if ($remain -gt 0) { Log "waiting ${remain} ms for crash cooldown"; Delay $remain }
}

function Get-Diag([string]$why) {
  $m = Send-Cmd 'diag()'
  $d = Wait-For $m (DiagP 'request') 2000
  if (-not $d) { throw "no diag request line ($why)" }
  return $d
}

function Run-Test([string]$name, [scriptblock]$body, [bool]$cleanFirst = $true) {
  $script:warns.Clear()
  $status = 'PASS'; $detail = ''
  try {
    if ($cleanFirst) { Cleanup }
    $out = @(& $body)
    $detail = [string]($out | Where-Object { $_ -is [string] } | Select-Object -Last 1)
  } catch {
    $status = 'FAIL'; $detail = $_.Exception.Message
    try { Cleanup } catch {}
  }
  $color = if ($status -eq 'PASS') { 'Green' } else { 'Red' }
  $line = "$status $name — $detail"
  Write-Host $line -ForegroundColor $color
  Log $line
  foreach ($w in $script:warns) {
    Write-Host "WARN $name — $w" -ForegroundColor Yellow
    Log "WARN $name — $w"
  }
  $script:results.Add([pscustomobject]@{ name = $name; status = $status; detail = $detail; warns = @($script:warns) })
}

# ----------------------------------------------------------------- tests ---
$i2cMeaning = @{
  2 = 'address not acknowledged: check OLED wiring (SDA A4, SCL A5), power, I2C address 0x3C vs 0x3D'
  3 = 'data not acknowledged'
  4 = 'other I2C bus error'
  5 = 'I2C timeout: bus stuck (SDA/SCL held low)'
}

Write-Host "SafeRide device suite on $Port, expecting fw $ExpectFw. Log: $logPath" -ForegroundColor Gray
Log "suite start port=$Port expectFw=$ExpectFw"
Write-Host 'Waiting for boot (opening the port resets the UNO)...' -ForegroundColor Gray

Run-Test 'boot_line' {
  $b = Wait-For 0 { param($o) $o.type -eq 'status' -and $o.status -eq 'boot' } 8000
  Assert $b 'no {"type":"status","status":"boot"} line within 8 s of opening the port (board not reset? wrong port/baud?)'
  Assert ($b.o.device -eq 'SafeRide-UNO') "device is '$($b.o.device)'"
  Assert ($b.o.fw -eq $ExpectFw) "fw is '$($b.o.fw)', expected '$ExpectFw'"
  return "boot line, fw $($b.o.fw)"
} $false

Run-Test 'boot_diag' {
  $d = Wait-For 0 (DiagP 'boot') 8000
  Assert $d 'no diag event:"boot" after the boot line (OLED self-test takes ~2 s)'
  $o = $d.o
  foreach ($k in 'oled', 'imu', 'gps_chars', 'gps_ok', 'gps_bad', 'uptime_s', 'free_ram') { Assert (Has $o $k) "boot diag missing field '$k'" }
  Assert ($o.oled -in 'ok', 'missing') "oled='$($o.oled)'"
  Assert ($o.imu -in 'ok', 'none') "imu='$($o.imu)'"
  Assert ($d.raw -match '"oled":"[a-z]+","imu":"') 'imu must directly follow oled'
  foreach ($k in 'gps_chars', 'gps_ok', 'gps_bad', 'uptime_s', 'free_ram') { Assert (IsNum $o.$k) "$k is not a number" }
  Assert ($o.free_ram -gt 200) "free_ram only $($o.free_ram) bytes: stack/heap collision risk"
  Assert ($o.uptime_s -le 15) "uptime_s=$($o.uptime_s) on boot diag: board did not just reset"
  return "oled=$($o.oled) imu=$($o.imu) free_ram=$($o.free_ram)"
} $false

Run-Test 'gps_schema' {
  $g = Wait-For $script:lines.Count $GpsP 5000
  Assert $g 'no real gps line within 5 s (status no_gps_data means no bytes from the GPS: check NEO-6M TX -> D2 and power)'
  $o = $g.o
  Assert ($o.device -eq 'SafeRide-UNO' -and $o.fw -eq $ExpectFw) 'bad header'
  Assert ($o.fix -is [bool]) 'fix is not a boolean'
  foreach ($k in 'satellites', 'sats_view', 'hdop', 'age_ms') { Assert (Has $o $k) "gps line missing '$k'" }
  Assert ($g.raw -match '"satellites":[^,]+,"sats_view":') 'sats_view must directly follow satellites'
  Assert (-not (Has $o 'sim')) 'sim key present while simulation is off'
  foreach ($k in 'satellites', 'sats_view') { Assert (($null -eq $o.$k) -or ((IsNum $o.$k) -and $o.$k -ge 0 -and $o.$k -le 60)) "$k out of range: $($o.$k)" }
  Assert (($null -eq $o.hdop) -or ((IsNum $o.hdop) -and $o.hdop -ge 0)) "hdop invalid: $($o.hdop)"
  Assert (($null -eq $o.age_ms) -or ((IsNum $o.age_ms) -and $o.age_ms -ge 0)) "age_ms invalid: $($o.age_ms)"
  if ($o.fix) {
    Assert ((IsNum $o.lat) -and [math]::Abs($o.lat) -le 90) "lat invalid: $($o.lat)"
    Assert ((IsNum $o.lon) -and [math]::Abs($o.lon) -le 180) "lon invalid: $($o.lon)"
    Assert (Has $o 'speed_kmph') 'fix:true but no speed_kmph'
    Assert (($null -eq $o.speed_kmph) -or (IsNum $o.speed_kmph)) 'speed_kmph invalid'
    return "fix lat=$($o.lat) lon=$($o.lon) sats=$($o.satellites)/$($o.sats_view)"
  }
  Assert (-not ((Has $o 'lat') -or (Has $o 'lon') -or (Has $o 'speed_kmph'))) 'fix:false but lat/lon/speed_kmph present'
  return "no fix (sats=$($o.satellites)/$($o.sats_view)): schema ok. Take the board outdoors to see a fix"
}

Run-Test 'gps_cadence' {
  $m = $script:lines.Count
  $g = Wait-N $m $GpsP 6 9000
  Assert ($g.Count -ge 5) "only $($g.Count) gps lines in 9 s"
  $d = for ($k = 1; $k -lt $g.Count; $k++) { $g[$k].t - $g[$k - 1].t }
  $mean = ($d | Measure-Object -Average).Average
  $max = ($d | Measure-Object -Maximum).Maximum
  Assert ($mean -ge 900 -and $mean -le 1100) "mean interval $([int]$mean) ms, expected ~1000"
  Assert ($max -le 1600) "max interval $max ms"
  return "$($g.Count) lines, mean $([int]$mean) ms, max $max ms"
}

Run-Test 'diag_periodic' {
  # Boot diag at ~boot+2 s, periodic every 10 s. Search the whole log, wait if needed.
  $p = @(Wait-N 0 (DiagP 'periodic') 2 14000)
  Assert ($p.Count -ge 1) 'no diag event:"periodic" within the first ~26 s'
  $o = $p[0].o
  foreach ($k in 'oled', 'imu', 'gps_chars', 'gps_ok', 'gps_bad', 'uptime_s', 'free_ram') { Assert (Has $o $k) "periodic diag missing '$k'" }
  if ($p.Count -ge 2) {
    $dt = $p[1].t - $p[0].t
    Assert ($dt -ge 9000 -and $dt -le 11500) "periodic diag spacing $dt ms, expected ~10000"
    return "spacing $dt ms"
  }
  return "periodic diag seen (only one in window)"
} $false

Run-Test 'oled_state' {
  $d = (Get-Diag 'oled state').o
  if ($d.oled -eq 'ok') {
    Assert (-not (Has $d 'i2c_err')) 'oled ok but i2c_err present'
    return 'OLED answered on I2C'
  }
  Assert ($d.oled -eq 'missing') "oled='$($d.oled)'"
  Assert (Has $d 'i2c_err') 'oled missing but no i2c_err'
  $why = $i2cMeaning[[int]$d.i2c_err]
  Warn "OLED missing, i2c_err=$($d.i2c_err): $why. The firmware keeps running over serial; selftest() will report 'oled missing'"
  return "OLED missing (reported correctly, i2c_err=$($d.i2c_err))"
}

Run-Test 'imu_field' {
  $d = (Get-Diag 'imu').o
  Assert ($d.imu -in 'ok', 'none') "imu='$($d.imu)'"
  if ($d.imu -eq 'none') { return 'imu:"none" (no MPU-6050 at 0x68: impact detection inactive; expected today)' }
  return 'imu:"ok" (MPU-6050 found; impact path active but not exercised by this suite)'
}

Run-Test 'cmd_help' {
  $m = Send-Cmd 'help()'
  $a = Expect-Ack $m 'help' $true
  Assert ($a.o.info -is [string] -and $a.o.info.Length -gt 10) 'help ack has no info text'
  foreach ($c in 'status', 'diag', 'crash', 'cancel', 'sim', 'selftest') { Assert ($a.o.info -match $c) "help info does not mention $c" }
  return "info: $($a.o.info)"
}

Run-Test 'cmd_status' {
  $m = Send-Cmd 'status()'
  $a = Expect-Ack $m 'status' $true
  $g = Wait-For $m $GpsP 1500
  $d = Wait-For $m (DiagP 'request') 1500
  Assert $g 'no gps line after status()'
  Assert $d 'no diag request line after status()'
  Assert ($a.idx -lt $g.idx -and $g.idx -lt $d.idx) 'order must be ack, gps, diag'
  Assert (Has $g.o 'sats_view') 'status gps line missing sats_view'
  return 'ack, gps line, diag request in order'
}

Run-Test 'cmd_diag' {
  $m = Send-Cmd 'diag()'
  $a = Expect-Ack $m 'diag' $true
  $d = Wait-For $m (DiagP 'request') 1500
  Assert $d 'no diag request line after diag()'
  Assert ($a.idx -lt $d.idx) 'diag line came before the ack'
  foreach ($k in 'oled', 'imu', 'gps_chars', 'gps_ok', 'gps_bad', 'uptime_s', 'free_ram') { Assert (Has $d.o $k) "diag missing '$k'" }
  return "diag request: uptime $($d.o.uptime_s) s, free_ram $($d.o.free_ram)"
}

Run-Test 'cmd_unknown' {
  $m = Send-Cmd 'frobnicate()'
  [void](Expect-Ack $m 'frobnicate' $false 'unknown command')
  $m = Send-Cmd 'crash(1'                  # malformed: missing ')'
  $b = Wait-For $m { param($o) $o.type -eq 'ack' } 1500
  Assert ($b -and $b.o.ok -eq $false -and $b.o.error -eq 'unknown command') "malformed command not rejected: $($b.raw)"
  $m = Send-Cmd 'help(1)'
  [void](Expect-Ack $m 'help' $false 'bad args')
  return 'unknown command / malformed / bad args rejected'
}

Run-Test 'cmd_case_crlf_whitespace' {
  $m = Send-Cmd 'HELP()' "`r`n"
  [void](Expect-Ack $m 'help' $true)
  $m = Send-Cmd '   DiAg(  )   ' "`r`n"
  [void](Expect-Ack $m 'diag' $true)
  return 'upper case, CRLF and padding accepted'
}

Run-Test 'cmd_too_long' {
  $long = 'x' * 60
  $m = Send-Cmd $long
  $a = Wait-For $m { param($o) $o.type -eq 'ack' } 1500
  Assert ($a -and $a.o.ok -eq $false -and $a.o.error -eq 'too long') "60-char line not rejected as 'too long': $($a.raw)"
  $m = Send-Cmd 'help()'                   # the device must be back to normal after the discard
  [void](Expect-Ack $m 'help' $true)
  $edge = 'sim(' + (' ' * 34) + '0)'
  Assert ($edge.Length -eq 40) 'test bug: edge command is not 40 chars'
  $m = Send-Cmd $edge
  [void](Expect-Ack $m 'sim' $true)        # exactly 40 chars is accepted
  $over = 'sim(' + (' ' * 35) + '0)'
  Assert ($over.Length -eq 41) 'test bug: over-length command is not 41 chars'
  $m = Send-Cmd $over
  $b = Wait-For $m { param($o) $o.type -eq 'ack' } 1500
  Assert ($b -and $b.o.ok -eq $false -and $b.o.error -eq 'too long') "41-char line not rejected: $($b.raw)"
  return '41+ chars rejected, 40 accepted, recovers afterwards'
}

Run-Test 'sim_bad_args' {
  foreach ($c in 'sim()', 'sim(abc)', 'sim(500)', 'sim(-1)', 'sim(91,0,0)', 'sim(-91,0,0)', 'sim(0,181,0)', 'sim(0,-181,0)',
                 'sim(0,0,-1)', 'sim(0,0,401)', 'sim(1,2)', 'sim(1,2,3,4)', 'sim(40,)', 'sim(nan)', 'sim(inf)') {
    $m = Send-Cmd $c
    $a = Wait-For $m (AckP 'sim') 1500
    Assert $a "no ack for $c"
    Assert ($a.o.ok -eq $false -and $a.o.error -eq 'bad args') "$c was not rejected with 'bad args': $($a.raw)"
  }
  $m = Send-Cmd 'status()'
  $g = Wait-For $m $GpsP 1500
  Assert ($g -and -not (Has $g.o 'sim')) 'a rejected sim() command turned simulation on'
  return '15 invalid sim() forms rejected, simulation stayed off'
}

Run-Test 'sim_values' {
  $m = Do-Cmd 'sim(9.146440,77.831640,40)' 'sim'
  $g = Wait-For $m $SimGpsP 2500
  Assert $g 'no gps line with "sim":true within 2.5 s'
  $o = $g.o
  Assert ($o.fix -eq $true) 'sim gps line has fix:false'
  # Floats on AVR carry ~7 significant digits, so allow 1e-4 deg (about 10 m).
  Assert (Near $o.lat 9.14644 0.0001) "lat $($o.lat)"
  Assert (Near $o.lon 77.83164 0.0001) "lon $($o.lon)"
  Assert (Near $o.speed_kmph 40.0 0.05) "speed $($o.speed_kmph)"
  Assert ($o.age_ms -eq 0) "age_ms $($o.age_ms), expected 0"
  Assert ($g.raw -match '"sim":true\}$') '"sim":true must be the last field'
  foreach ($k in 'satellites', 'sats_view', 'hdop') { Assert (Has $o $k) "sim line missing $k" }
  # speed-only form keeps the position
  $m = Do-Cmd 'sim(55)' 'sim'
  $g2 = Wait-For $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -gt 50 } 2500
  Assert $g2 'no sim line with speed 55 after sim(55)'
  Assert ((Near $g2.o.lat 9.14644 0.0001) -and (Near $g2.o.lon 77.83164 0.0001)) 'sim(55) changed the position'
  # negative coordinates, fractional speed
  $m = Do-Cmd 'sim(-33.8688,151.2093,12.5)' 'sim'
  $g3 = Wait-For $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -lt 20 } 2500
  Assert $g3 'no sim line after sim(-33.8688,151.2093,12.5)'
  Assert ((Near $g3.o.lat -33.8688 0.0005) -and (Near $g3.o.lon 151.2093 0.0005) -and (Near $g3.o.speed_kmph 12.5 0.05)) "negative/fractional values wrong: $($g3.raw)"
  return 'values reported (within float precision), sim:true last, position kept by sim(speed)'
}

Run-Test 'sim_off' {
  [void](Do-Cmd 'sim(40)' 'sim')
  $s = Wait-For $script:lines.Count $SimGpsP 2500
  Assert $s 'sim never produced sim:true lines'
  $m = Do-Cmd 'sim(off)' 'sim'
  Delay 1300                                # let a regular report go by
  $m2 = Send-Cmd 'status()'
  $g = Wait-For $m2 $GpsP 1500
  Assert $g 'no gps line after status()'
  Assert (-not (Has $g.o 'sim')) 'sim key still present after sim(off)'
  $late = $script:lines | Where-Object { $_.idx -ge $m -and $_.o -and $_.o.type -eq 'gps' -and $_.o.sim -eq $true }
  Assert (-not $late) 'a sim:true gps line was printed after the sim(off) ack'
  return 'sim lines stop after sim(off)'
}

Run-Test 'decel_no_false_positive' {
  # 40 -> 20 -> 0 in steps: never >=25 followed by <=5 in one report, so no crash.
  [void](Do-Cmd 'sim(9.14644,77.83164,40)' 'sim')
  $m0 = $script:lines.Count
  Assert ((Wait-N $m0 { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -gt 35 } 2 4000).Count -eq 2) 'did not see 2 sim reports at 40'
  $m = Do-Cmd 'sim(20)' 'sim'
  Assert ((Wait-N $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -lt 25 } 2 4000).Count -eq 2) 'did not see 2 sim reports at 20'
  $m = Do-Cmd 'sim(0)' 'sim'
  Assert ((Wait-N $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -lt 1 } 2 4000).Count -eq 2) 'did not see 2 sim reports at 0'
  $e = @($script:lines | Where-Object { $_.idx -ge $m0 -and $_.o -and $_.o.type -eq 'event' -and $_.o.event -eq 'crash' })
  Assert ($e.Count -eq 0) "crash reported for a gradual stop: $($e[0].raw)"
  return 'gradual 40 -> 20 -> 0 produced no crash'
}

Run-Test 'decel_gps' {
  Wait-Cooldown
  $m = Do-Cmd 'sim(9.14644,77.83164,40)' 'sim'
  $two = Wait-N $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -gt 35 } 2 4000
  Assert ($two.Count -eq 2) 'did not see 2 sim reports at 40'
  $m = Do-Cmd 'sim(0)' 'sim'
  $e = Wait-For $m (EventP 'crash') 3500
  Assert $e 'no crash event after 40 -> 0 km/h in one report'
  $o = $e.o
  Assert ($o.source -eq 'gps_decel') "source '$($o.source)', expected gps_decel"
  Assert (Near $o.speed_before 40 1.0) "speed_before $($o.speed_before)"
  Assert (Near $o.speed_after 0 1.0) "speed_after $($o.speed_after)"
  Assert ($null -eq $o.peak_g) 'peak_g should be null for gps_decel'
  Assert ((Near $o.lat 9.14644 0.001) -and (Near $o.lon 77.83164 0.001)) "event position $($o.lat),$($o.lon)"
  Assert ((IsNum $o.id) -and $o.id -ge 1) 'bad id'
  foreach ($k in 'id', 'source', 'speed_before', 'speed_after', 'peak_g', 'lat', 'lon') { Assert (Has $o $k) "crash event missing '$k'" }
  return "gps_decel id=$($o.id) $($o.speed_before) -> $($o.speed_after) km/h"
}

Run-Test 'crash_simulated' {
  # No simulation, no fix needed: all fields present, speeds may be null.
  $m = Send-Cmd 'crash()'
  [void](Expect-Ack $m 'crash' $true)
  $e = Wait-For $m (EventP 'crash') 1500
  Assert $e 'no crash event after crash()'
  $o = $e.o
  Assert ($o.source -eq 'simulated') "source '$($o.source)'"
  foreach ($k in 'id', 'source', 'speed_before', 'speed_after', 'peak_g', 'lat', 'lon') { Assert (Has $o $k) "crash event missing '$k'" }
  Assert ($null -eq $o.peak_g) 'peak_g should be null for simulated'
  Assert (($null -eq $o.speed_before) -eq ($null -eq $o.speed_after)) 'speed_before/after null-ness differs'
  $id1 = $o.id
  # With simulation: speeds and position come from the simulation, id increments by 1.
  [void](Do-Cmd 'sim(12.5,-45.25,33.3)' 'sim')
  $m = Send-Cmd 'crash()'
  [void](Expect-Ack $m 'crash' $true)
  $e2 = Wait-For $m (EventP 'crash') 1500
  Assert $e2 'no second crash event'
  $p = $e2.o
  Assert ($p.id -eq $id1 + 1) "id went $id1 -> $($p.id), expected +1"
  Assert ((Near $p.speed_before 33.3 0.06) -and (Near $p.speed_after 33.3 0.06)) "speeds $($p.speed_before)/$($p.speed_after)"
  Assert ((Near $p.lat 12.5 0.001) -and (Near $p.lon -45.25 0.001)) "position $($p.lat),$($p.lon)"
  Assert ($e2.raw -match '"speed_before":33\.3,"speed_after":33\.3,"peak_g":null') 'number formatting (1 decimal speeds, null peak_g)'
  return "crash() ids $id1 -> $($p.id), sim values carried"
}

Run-Test 'cancel' {
  $m = Send-Cmd 'crash()'
  [void](Expect-Ack $m 'crash' $true)
  $e = Wait-For $m (EventP 'crash') 1500
  Assert $e 'no crash event'
  $m = Send-Cmd 'cancel()'
  $a = Expect-Ack $m 'cancel' $true
  $c = Wait-For $m (EventP 'crash_cancelled') 1500
  Assert $c 'no crash_cancelled event after cancel()'
  Assert ($c.o.id -eq $e.o.id) "cancelled id $($c.o.id) != crash id $($e.o.id)"
  Assert ($a.idx -lt $c.idx) 'event came before the ack'
  $m = Send-Cmd 'cancel()'
  [void](Expect-Ack $m 'cancel' $false 'no active crash')
  $m = Send-Cmd 'crash()'                    # crash() still works right after a cancel (cooldown does not block it)
  [void](Expect-Ack $m 'crash' $true)
  $e3 = Wait-For $m (EventP 'crash') 1500
  Assert ($e3 -and $e3.o.id -eq $e.o.id + 1) 'crash() after cancel did not produce the next id'
  return "cancelled id $($c.o.id); second cancel() rejected; crash() works again"
}

if (-not $SkipSlow) {
  Run-Test 'cooldown_and_alert_expiry' {
    $m = Send-Cmd 'crash()'
    [void](Expect-Ack $m 'crash' $true)
    $e = Wait-For $m (EventP 'crash') 1500
    Assert $e 'no crash event'
    $t0 = $e.t
    # (1) within the 30 s cooldown a GPS deceleration must not produce a new detected crash
    $m = Do-Cmd 'sim(40)' 'sim'
    Assert ((Wait-N $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -gt 35 } 2 4000).Count -eq 2) 'no 2 sim reports at 40'
    $m = Do-Cmd 'sim(0)' 'sim'
    $n = Wait-For $m (EventP 'crash') 3500
    Assert (-not $n) "a crash was detected during the cooldown: $($n.raw)"
    # (2) the alert window ends by itself after 30 s: cancel() must then fail
    $left = 31000 - ($sw.ElapsedMilliseconds - $t0)
    if ($left -gt 0) { Delay $left }
    $m = Send-Cmd 'cancel()'
    [void](Expect-Ack $m 'cancel' $false 'no active crash')
    # (3) after the cooldown the detector works again
    $m = Do-Cmd 'sim(40)' 'sim'
    Assert ((Wait-N $m { param($o) $o.type -eq 'gps' -and $o.sim -eq $true -and $o.speed_kmph -gt 35 } 2 4000).Count -eq 2) 'no 2 sim reports at 40 (2)'
    $m = Do-Cmd 'sim(0)' 'sim'
    $n2 = Wait-For $m (EventP 'crash') 3500
    Assert $n2 'no crash detected after the cooldown expired'
    Assert ($n2.o.source -eq 'gps_decel') "source '$($n2.o.source)'"
    return 'no crash in cooldown; alert expired after 30 s; detector works after cooldown'
  }
} else {
  Write-Host 'SKIP cooldown_and_alert_expiry — -SkipSlow' -ForegroundColor DarkGray
}

Run-Test 'selftest' {
  $d = (Get-Diag 'selftest precheck').o
  $m = Send-Cmd 'selftest()'
  if ($d.oled -ne 'ok') {
    [void](Expect-Ack $m 'selftest' $false 'oled missing')
    Warn 'OLED missing: selftest() correctly answered ok:false "oled missing"; the on-screen SUCCESSFUL test was NOT exercised'
    return 'ack ok:false "oled missing" (expected without a display)'
  }
  [void](Expect-Ack $m 'selftest' $true)
  # the self-test blocks ~2 s but keeps feeding the GPS; the device must come back
  $m2 = Send-Cmd 'diag()'
  $d2 = Wait-For $m2 (DiagP 'request') 5000
  Assert $d2 'device did not answer diag() within 5 s after selftest()'
  Assert ($d2.o.oled -eq 'ok') "oled='$($d2.o.oled)' after selftest"
  $g = Wait-For $m $GpsP 4000
  Assert $g 'no gps line within 4 s after selftest()'
  return 'ack ok, device responsive afterwards, gps lines resume (check the screen showed SUCCESSFUL)'
}

Run-Test 'crash_id_sequence' {
  Pump
  $ev = @($script:lines | Where-Object { $_.o -and $_.o.type -eq 'event' -and $_.o.event -eq 'crash' })
  Assert ($ev.Count -ge 3) "only $($ev.Count) crash events logged"
  $first = $ev[0].o.id
  Assert ($first -eq 1) "first crash id since boot is $first, expected 1 (board not reset when the port opened?)"
  for ($k = 1; $k -lt $ev.Count; $k++) { Assert ($ev[$k].o.id -eq $ev[$k - 1].o.id + 1) "id sequence broke: $($ev[$k - 1].o.id) -> $($ev[$k].o.id)" }
  $ids = $ev | ForEach-Object { $_.o.id }
  foreach ($c in ($script:lines | Where-Object { $_.o -and $_.o.type -eq 'event' -and $_.o.event -eq 'crash_cancelled' })) {
    Assert ($c.o.id -in $ids) "crash_cancelled for unknown id $($c.o.id)"
  }
  return "$($ev.Count) crash ids sequential from 1"
} $false

Run-Test 'protocol_headers' {
  Pump
  $boot = $script:lines | Where-Object { $_.o -and $_.o.type -eq 'status' -and $_.o.status -eq 'boot' } | Select-Object -First 1
  Assert $boot 'no boot line'
  $bad = @($script:lines | Where-Object { $_.idx -ge $boot.idx -and (-not $_.o -or $_.o.device -ne 'SafeRide-UNO' -or $_.o.fw -ne $ExpectFw -or -not $_.o.type) })
  Assert ($bad.Count -eq 0) "line without a valid header/JSON: $($bad[0].raw)"
  $types = ($script:lines | Where-Object { $_.o } | ForEach-Object { $_.o.type } | Sort-Object -Unique) -join ','
  return "all $($script:lines.Count) lines have the header; types seen: $types"
} $false

# ------------------------------------------------------------- summary ---
Cleanup
$sp.Close()
$pass = @($script:results | Where-Object status -eq 'PASS').Count
$fail = @($script:results | Where-Object status -eq 'FAIL').Count
$warnN = ($script:results | ForEach-Object { $_.warns.Count } | Measure-Object -Sum).Sum
$sum = "SUMMARY: $pass passed, $fail failed, $warnN warning(s), $($script:results.Count) tests in $([int]($sw.ElapsedMilliseconds / 1000)) s"
Write-Host ''
Write-Host $sum -ForegroundColor $(if ($fail) { 'Red' } else { 'Green' })
Write-Host 'Not verifiable over serial (check by eye / hardware): OLED alert screen (CRASH / DETECTED or SIMULATED / "cancel() to clear") and its return to the normal screen; the " SIM" marker and Sats:<used>/<in view> line; MPU-6050 impact detection (needs the sensor fitted; shake test > 4 g).' -ForegroundColor Gray
Log $sum
foreach ($r in $script:results) { Log ("RESULT {0} {1} — {2}" -f $r.status, $r.name, $r.detail) }
$logW.Close()
Write-Host "Log: $logPath" -ForegroundColor Gray
exit $(if ($fail) { 1 } else { 0 })
