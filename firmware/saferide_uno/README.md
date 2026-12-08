# SafeRide UNO firmware 1.3.0

Arduino UNO + NEO-6M GPS + I2C OLED. Prints one JSON line per second on hardware serial
(115200 baud: USB and pin D1 carry the same bytes) and shows status on the OLED. No MPU-6050 is
fitted (the optional impact code stays in the sketch and reports `imu:"none"`). Prototype, not a
certified safety device.

## Wiring

| Part | Pin | UNO |
|------|-----|-----|
| NEO-6M | TX | D2 (NeoSWSerial RX) |
| NEO-6M | RX | not connected (D3 reserved) |
| NEO-6M / OLED | GND | GND (common ground) |
| NEO-6M / OLED | VCC | check the voltage marking on each module; do not guess |
| OLED | SDA / SCL | A4 / A5 |
| ESP32-CAM | U0R (GPIO3) | D1 (hardware TX) through a 5 V to 3.3 V divider: D1 -> 1 k -> U0R, U0R -> 2 k -> GND (or a level shifter) |
| ESP32-CAM | GND | GND (common ground) |

D1 is the UNO's hardware TX, so the ESP32-CAM receives exactly what USB shows. Do not add a second
software serial port for the CAM: it would corrupt GPS reception on D2 (NeoSWSerial allows one
listener and disables interrupts while transmitting). Disconnect D1 from the CAM while uploading
the sketch over USB (D1 is shared with the USB-serial chip). The CAM's own TX is not wired to the
UNO.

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
Build size of 1.3.0 (arduino:avr 1.8.8): flash 25 502 of 32 256 bytes (79 %),
global RAM 1 180 of 2 048 bytes (57 %, 868 left for the stack and locals).
Full command: `arduino-cli compile --fqbn arduino:avr:uno --build-path D:/arduino-build/saferide_uno firmware/saferide_uno`.

## Serial protocol

One JSON object per line, terminated by `\n`. Every line starts with the header
`{"device":"SafeRide-UNO","fw":"1.3.0","type":...` (omitted below after the first example):

```
{"device":"SafeRide-UNO","fw":"1.3.0","type":"status","status":"boot","boot":42}
{"type":"gps","fix":true,"lat":8.764200,"lon":78.134800,"speed_kmph":0.8,"satellites":7,"sats_view":11,"hdop":1.2,"age_ms":450,"utc":"2026-12-07T16:20:31Z"}
{"type":"gps","fix":false,"satellites":0,"sats_view":null,"hdop":null,"age_ms":null,"utc":null}
{"type":"gps","fix":true,"lat":9.146440,"lon":77.831640,"speed_kmph":40.0,"satellites":5,"sats_view":9,"hdop":1.8,"age_ms":0,"utc":null,"sim":true}
{"type":"status","status":"no_gps_data"}
{"type":"diag","event":"periodic","oled":"ok","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":60,"free_ram":800}
{"type":"diag","event":"oled_lost","oled":"missing","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":62,"free_ram":800,"i2c_err":2}
{"type":"event","event":"crash","id":3,"boot":42,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.146440,"lon":77.831640,"fix_age_ms":800,"utc":"2026-12-07T16:20:31Z"}
{"type":"event","event":"crash_cancelled","id":3,"boot":42}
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
- `utc` (`"YYYY-MM-DDTHH:MM:SSZ"`) is present on every `gps` line: the GPS date and time when both
  are valid and under 2000 ms old, else `null` (always `null` while simulating).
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
| `crash` | `id` (u16, 1-based, per boot), `boot` (boot counter), `source` (`gps_decel`, `impact` or `simulated`), `speed_before`, `speed_after`, `peak_g`, `lat`, `lon`, `fix_age_ms`, `utc`. `speed_*`, `peak_g`, `lat`, `lon`, `fix_age_ms` and `utc` may be `null`. Speeds 1 decimal, `peak_g` 2, lat/lon 6. lat/lon are the last valid fix (or the simulated position); `peak_g` is only set for `impact`. For `impact`, `speed_before` is the last reported speed and `speed_after` is `null`; for `simulated`, both are the current speed |
| `crash_cancelled` | `id` of the crash that was cancelled, and `boot` |

- `boot` is a counter in EEPROM (bytes 0-1 magic `0x5A52`, bytes 2-3 the uint16 count), incremented once per power-up or reset and wrapping 65535 to 0. It is also on the `boot` status line. `boot` + `id` identify a crash across restarts.
- `fix_age_ms` is how old the last valid fix is when the crash fires (0 for a simulated position). If it is over 300000 (5 min), `lat` and `lon` are `null` but `fix_age_ms` is kept, so the server knows a fix once existed. With no fix since boot, `fix_age_ms`, `lat` and `lon` are all `null`.
- `utc` is the GPS time of the event when fresh (under 2000 ms), else `null`.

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
| `crash()` | ack, then a `crash` event with `source:"simulated"` (starts a 10 s alert and a 30 s cooldown) |
| `cancel()` | only in the first 10 s after a crash: ack + `crash_cancelled` event; otherwise `ok:false "no active crash"` |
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
  the first 10 s the crash is "active": `cancel()` is accepted only then and clears it
  (the cooldown still runs to its end). After 10 s the alert ends by itself and `cancel()`
  answers `no active crash`.
- **OLED**: while an alert is active the display shows a big `CRASH` /
  `DETECTED` (`SIMULATED` for `crash()`) and `cancel() to clear`, then returns
  to the normal screen after the 10 s window or on cancel. The normal screen shows
  `Sats:<used>/<in view> HDOP:<x>` and a ` SIM` marker on the status line while
  simulating.

**Limitations.** GPS-only detection is a heuristic at 1 Hz: a hard stop from
25 km/h looks the same as a crash, GPS speed is noisy and lags, and a crash that
does not drop the speed that fast is missed. The impact path needs the optional
MPU-6050 and a rigid mounting; its 4 g threshold is untuned. This is a prototype,
not an emergency service: it does not call anyone and must not be relied on for
safety.
