# SafeRide UNO firmware 1.2.0

Arduino UNO + NEO-6M GPS + I2C OLED (+ optional MPU-6050). Prints one JSON line per second on USB
serial (115200 baud) and shows status on the OLED. Prototype, not a certified
safety device.

## Wiring

| Part | Pin | UNO |
|------|-----|-----|
| NEO-6M | TX | D2 (NeoSWSerial RX) |
| NEO-6M | RX | not connected (D3 reserved) |
| NEO-6M / OLED | GND | GND (common ground) |
| NEO-6M / OLED | VCC | check the voltage marking on each module; do not guess |
| OLED | SDA / SCL | A4 / A5 |
| MPU-6050 (optional, not fitted today) | SDA / SCL, AD0 low (0x68) | A4 / A5 (shared bus) |

Use a data-capable USB cable.

## Libraries (Library Manager)

- `TinyGPSPlus` (Mikal Hart)
- `SSD1306Ascii` (Bill Greiman)
- `NeoSWSerial` (SlashDevin): GPS on D2. Used instead of `SoftwareSerial`, which
  disables interrupts during every received byte and made the UNO drop USB
  command bytes (115200 baud, 2-byte hardware buffer).

OLED settings (address 0x3C/0x3D, 128x64/128x32, SSD1306 vs SH1106) are the
commented `#define`s at the top of `saferide_uno.ino`. If the OLED is missing the
firmware keeps running over serial.

## Upload

1. Open `saferide_uno.ino` in Arduino IDE (folder name must stay `saferide_uno`).
2. Board: Arduino Uno, select the COM port, click Upload.
3. Tools > Serial Monitor, baud **115200**. You should see a `boot` line, then a
   `gps` line every second (`fix:false` until the GPS locks, usually outdoors).

From the command line: `arduino-cli compile --fqbn arduino:avr:uno firmware/saferide_uno`.
Build size of 1.2.0 (arduino:avr 1.8.8, 2026-12-07): flash 24 292 of 32 256 bytes (75 %),
global RAM 1 174 of 2 048 bytes (57 %, 874 left for the stack and locals).

## Serial protocol

One JSON object per line, terminated by `\n`. Every line starts with the header
`{"device":"SafeRide-UNO","fw":"1.2.0","type":...` (omitted below after the first example):

```
{"device":"SafeRide-UNO","fw":"1.2.0","type":"status","status":"boot"}
{"type":"gps","fix":true,"lat":8.764200,"lon":78.134800,"speed_kmph":0.8,"satellites":7,"sats_view":11,"hdop":1.2,"age_ms":450}
{"type":"gps","fix":false,"satellites":0,"sats_view":null,"hdop":null,"age_ms":null}
{"type":"gps","fix":true,"lat":9.146440,"lon":77.831640,"speed_kmph":40.0,"satellites":5,"sats_view":9,"hdop":1.8,"age_ms":0,"sim":true}
{"type":"status","status":"no_gps_data"}
{"type":"diag","event":"periodic","oled":"ok","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":60,"free_ram":800}
{"type":"diag","event":"oled_lost","oled":"missing","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":62,"free_ram":800,"i2c_err":2}
{"type":"event","event":"crash","id":1,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.146440,"lon":77.831640}
{"type":"event","event":"crash_cancelled","id":1}
{"type":"ack","cmd":"help","ok":true,"info":"help() status() ..."}
{"type":"ack","cmd":"cancel","ok":false,"error":"no active crash"}
```

### GPS line (`type:"gps"`, 1 Hz)

- `fix` is true only if the location is valid and at most 2000 ms old.
- When `fix` is false, `lat`, `lon` and `speed_kmph` are omitted.
- `satellites` (used, from GGA), `hdop`, `age_ms` are `null` when unavailable
  (`age_ms` with `fix:false` is the location age if one was ever valid, else `null`).
- `sats_view` (always present) is the number of satellites in view from the GSV
  sentence, `null` if never seen.
- `"sim":true` is appended only while simulation is on (see `sim()`); then
  `fix:true`, `age_ms:0`, and lat/lon/speed are the simulated values (satellites,
  hdop, sats_view still come from the real GPS). Floats have ~7 significant digits
  on AVR, so e.g. 77.83164 may print as 77.831642.
- `no_gps_data` is sent (at most every 5 s, in place of `gps` lines) when no
  bytes at all arrive from the GPS for over 5 s: check wiring. Not sent while
  simulation is on.

### Diagnostic line (`type:"diag"`)

Sent once after boot (`event:"boot"`, after the OLED self-test), every 10 s
(`periodic`), on OLED state changes (`oled_lost`, `oled_recovered`) and on
demand (`request`, from `status()` / `diag()`). It is not a reading: do not count
it as a `gps` line and do not forward it to the backend.

| Field | Meaning |
|-------|---------|
| `event` | `boot`, `periodic`, `request`, `oled_lost` or `oled_recovered` |
| `oled` | `ok` if the display answered at its I2C address on the last probe, else `missing` |
| `imu` | `ok` if an MPU-6050 answered at 0x68 at boot (impact detection active), else `none` |
| `i2c_err` | Only present when `oled` is `missing`: `Wire.endTransmission()` code. 2 = address not acknowledged (wiring, address, power), 3 = data not acknowledged, 4 = other bus error, 5 = timeout (bus stuck) |
| `gps_chars` | Bytes received from the GPS since boot. Stays at 0 or does not grow: GPS TX is not reaching D2, or the GPS has no power |
| `gps_ok` | NMEA sentences with a valid checksum. Growing means the GPS link is healthy (even without a fix) |
| `gps_bad` | NMEA sentences that failed the checksum. Growing while `gps_ok` does not: garbled data, check baud (9600) and wiring |
| `uptime_s` | Seconds since boot |
| `free_ram` | Estimated free RAM in bytes (UNO has 2048) |

Reading it: `gps_chars` 0 = no bytes; `gps_chars` growing but `gps_ok` 0 and
`gps_bad` growing = wrong baud or noise; `gps_ok` growing = fine.

The OLED is probed every 2 s. If it stops answering, `oled_lost` is sent and the
firmware keeps running over serial; when it answers again the display is
re-initialised, fully redrawn, and `oled_recovered` is sent. I2C has a 3 ms
timeout so a stuck bus cannot hang the loop.

### Event line (`type:"event"`)

| Event | Fields |
|-------|--------|
| `crash` | `id` (u16, 1-based, per boot), `source` (`gps_decel`, `impact` or `simulated`), `speed_before`, `speed_after`, `peak_g`, `lat`, `lon`. Any of the last five may be `null`. Speeds 1 decimal, `peak_g` 2, lat/lon 6. lat/lon are the last valid fix (or the simulated position); `peak_g` is only set for `impact`. For `impact`, `speed_before` is the last reported speed and `speed_after` is `null`; for `simulated`, both are the current speed |
| `crash_cancelled` | `id` of the crash that was cancelled |

### Ack line (`type:"ack"`)

Every command gets one: `"cmd":"<name>","ok":true` (optionally `"info"`) or
`"ok":false,"error":"<text>"`. The ack is sent before any data lines the command
triggers.

## Commands (USB serial, host to device)

Newline-terminated (`\n` or `\r\n`), case-insensitive, whitespace trimmed, at most
40 characters (longer: `ok:false "too long"` and the rest of the line is
discarded). Input is read without blocking the GPS feed.

| Command | Effect |
|---------|--------|
| `help()` | ack with `info` listing the commands |
| `status()` | ack, then one `gps` line and one `diag` line (`event:"request"`) |
| `diag()` | ack, then a `diag` line (`event:"request"`) |
| `crash()` | ack, then a `crash` event with `source:"simulated"` (starts a 30 s alert and cooldown) |
| `cancel()` | during the 30 s alert window: ack + `crash_cancelled` event; otherwise `ok:false "no active crash"` |
| `sim(<speed>)` | simulation on, speed km/h (0..400); keeps the last simulated lat/lon (0,0 if never set) |
| `sim(<lat>,<lon>,<speed>)` | simulation on with a position (lat +-90, lon +-180); out of range or malformed: `ok:false "bad args"` |
| `sim(off)` | simulation off |
| `selftest()` | re-run the OLED "SUCCESSFUL" self-test (~2 s); `ok:false "oled missing"` without a display |
| anything else | `ok:false "unknown command"` |

Simulated speeds feed the crash detector exactly like real ones, so the
GPS-deceleration path can be tested at a desk: `sim(40)`, wait two reports,
`sim(0)`.

## Crash detection

- **GPS deceleration**: evaluated on each 1 s report using the reported speed
  (real fix or simulated). If the previous speed sample was at least 25.0 km/h and
  the current one is at most 5.0 km/h and the samples are at most 2500 ms apart,
  that is a crash (`gps_decel`). Both samples need a valid fix.
- **Impact** (only if an MPU-6050 answers at 0x68 at boot; there is no re-probe):
  acceleration magnitude sampled every 20 ms at +-16 g. At 4.00 g or more, the peak
  over the next 100 ms is recorded and a crash (`impact`) is reported.
- **Cooldown / alert**: after any crash there is a 30 s cooldown with no new
  *detected* crash. `crash()` still works during it and starts a new alert. For
  30 s the crash is "active" and `cancel()` clears it (the cooldown still runs to
  its end).
- **OLED**: while an alert is active the display shows a big `CRASH` /
  `DETECTED` (`SIMULATED` for `crash()`) and `cancel() to clear`, then returns
  to the normal screen after the window or on cancel. The normal screen shows
  `Sats:<used>/<in view> HDOP:<x>` and a ` SIM` marker on the status line while
  simulating.

**Limitations.** GPS-only detection is a heuristic at 1 Hz: a hard stop from
25 km/h looks the same as a crash, GPS speed is noisy and lags, and a crash that
does not drop the speed that fast is missed. The impact path needs the optional
MPU-6050 and a rigid mounting; its 4 g threshold is untuned. This is a prototype,
not an emergency service: it does not call anyone and must not be relied on for
safety.
