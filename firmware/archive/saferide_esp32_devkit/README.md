# SafeRide ESP32 firmware 2.3.0

ESP32 DevKit + NEO-6M GPS + I2C OLED (+ optional MPU-6050). Prints one JSON line per second on
USB serial (115200 baud), shows status on the OLED, and can upload to the Convex backend over
Wi-Fi and HTTPS. Since 2.1.0 the same JSON lines are also sent to the phone app over Bluetooth LE
(see [Bluetooth LE](#bluetooth-le)). Prototype, not a certified safety device.

This replaces the Arduino UNO firmware 1.2.0 (still in git history). GPS handling, crash
detection, thresholds, serial lines and commands are unchanged; the cloud upload and the config
commands are new.

## Wiring

Target board: generic ESP32 DevKit (30 or 38 pin), FQBN `esp32:esp32:esp32`. The pins are
`#define`s at the top of `saferide_esp32.ino`.

| Part | Pin | ESP32 DevKit |
|------|-----|--------------|
| NEO-6M | TX | GPIO16 (UART2 RX) |
| NEO-6M | RX | GPIO17 (UART2 TX); optional, the firmware only listens |
| NEO-6M | VCC | 3.3 V (see power notes) |
| NEO-6M / OLED / MPU-6050 | GND | GND (common ground) |
| OLED (SSD1306, I2C) | SDA / SCL | GPIO21 / GPIO22 |
| OLED | VCC | 3.3 V |
| MPU-6050 (optional, 0x68, AD0 low) | SDA / SCL | GPIO21 / GPIO22 (shared bus) |
| MPU-6050 | VCC | 3.3 V |

Power notes:

- The ESP32 GPIOs are 3.3 V only and are not 5 V tolerant.
- NEO-6M breakout boards usually have a 3.3 V regulator and accept 3.3 V or 5 V on VCC. Check
  the marking on your module. Powering it from 3.3 V is simplest. If you power it from 5 V (VIN
  pin), its TX is still 3.3 V logic on most boards, which is what GPIO16 needs; verify with a
  meter before connecting. Never feed a 5 V logic signal into GPIO16.
- Most SSD1306 and MPU-6050 boards also run at 3.3 V. If a board has pull-ups to 5 V on SDA/SCL,
  remove them or power the board at 3.3 V.
- Wi-Fi transmit bursts draw up to ~350 mA. Use a USB cable and port that can supply it; a weak
  supply shows up as random resets (`uptime_s` restarting) once `cloud on` is active.
- Use a data-capable USB cable (charge-only cables do not show a serial port).

OLED settings (address 0x3C/0x3D, 128x64/128x32, SSD1306 vs SH1106) are the commented `#define`s
at the top of the sketch. If the OLED is missing, the firmware keeps running over serial. The I2C
bus has a 20 ms timeout so a stuck bus cannot hang the loop (the UNO used 3 ms per wait; the ESP32
timeout covers a whole transaction).

## Libraries and build

- `TinyGPSPlus` (Mikal Hart)
- `SSD1306Ascii` (Bill Greiman)
- `NimBLE-Arduino` 2.x (h2zero), built and checked with 2.6.0. The 2.x callbacks take a
  `NimBLEConnInfo&` and differ from 1.x, so 1.x will not compile.
- `WiFi`, `HTTPClient`, `WiFiClientSecure`, `Preferences`, `Wire` come with the ESP32 Arduino core.

```
arduino-cli core install esp32:esp32 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli lib install TinyGPSPlus SSD1306Ascii NimBLE-Arduino
arduino-cli compile --fqbn esp32:esp32:esp32:PartitionScheme=min_spiffs firmware/saferide_esp32 --warnings default
arduino-cli upload  --fqbn esp32:esp32:esp32:PartitionScheme=min_spiffs -p COM5 firmware/saferide_esp32
```

Built with ESP32 core 4.0.0 and NimBLE-Arduino 2.6.0: 1.40 MB of flash (71% of the 1.9 MB min_spiffs app
partition) and 65 KB of static RAM.

**Partition scheme.** Wi-Fi + TLS + BLE no longer fit the default 1.2 MB app partition (2.0.0
without BLE already used 87% of it). Build and upload with "Minimal SPIFFS (1.9MB APP with OTA)"
(`PartitionScheme=min_spiffs` in the FQBN, as above; `huge_app` also works but has no OTA slot).
In the Arduino IDE: Tools > Partition Scheme > Minimal SPIFFS. The sketch does not use SPIFFS;
settings live in NVS, which every scheme keeps. Changing the partition scheme needs a full upload
over USB; saved settings (NVS) are not erased by it.

**Windows, user folder with a space** (for example `C:\Users\First Last`): core 4.0.0's link step
(`configure_link_libs.cmd`) breaks on that path with "'C:\Users\First' is not recognized". Map
the data folder to a drive letter for the build:

```powershell
subst S: "$env:LOCALAPPDATA"
$env:ARDUINO_DIRECTORIES_DATA = 'S:\Arduino15'
arduino-cli compile --fqbn esp32:esp32:esp32 firmware/saferide_esp32 --build-path D:\saferide-build
subst S: /d
```

In the Arduino IDE: board "ESP32 Dev Module", open `saferide_esp32.ino` (the folder name must
stay `saferide_esp32`; `cloud.cpp`, `cloud.h`, `ble.cpp`, `ble.h` and `certs.h` live next to it).

Opening the serial port resets most DevKits through DTR/RTS. The repo scripts pulse a clean
reset themselves (DTR low so GPIO0 stays high, RTS pulse on EN). A terminal program that holds
DTR/RTS low-then-high in the wrong order can leave the board in the bootloader (nothing is
printed); press EN to recover. After a reset the ROM prints a few non-JSON lines at 115200 baud
before the firmware starts; the parser ignores them.

## Serial protocol

One JSON object per line, terminated by `\n`, header
`{"device":"SafeRide-ESP32","fw":"2.3.0","type":...`. Lines are the same as on the UNO
(`status`, `gps`, `diag`, `event`, `ack`), plus a `config` line and some new `status` values and
`diag` fields. See `scripts/protocol/` for the parser and its tests.

```
{"device":"SafeRide-ESP32","fw":"2.3.0","type":"status","status":"boot"}
{"type":"gps","fix":true,"lat":8.764200,"lon":78.134800,"speed_kmph":0.8,"satellites":7,"sats_view":11,"hdop":1.2,"age_ms":450}
{"type":"diag","event":"periodic","oled":"ok","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":60,"free_ram":187000,"wifi":"connected","rssi":-58,"cloud":"ready","uploads_ok":11,"uploads_failed":0,"last_http":200}
{"type":"config","ssid":"MyWifi","url":"https://happy-animal-123.convex.site","interval":30,"cloud":"on","token_set":true,"pass_set":true}
{"type":"status","status":"auth_failed","http":403}
{"type":"event","event":"crash","id":1,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.146440,"lon":77.831640}
{"type":"event","event":"crash_cancelled","id":1}
{"type":"ack","cmd":"interval","ok":false,"error":"interval must be 10..3600"}
```

The `gps`, `event` and `ack` lines, and `status` `boot` / `no_gps_data`, are exactly as described
for firmware 1.2.0: `fix` true only for a location at most 2000 ms old; `lat`, `lon` and
`speed_kmph` omitted without a fix; `sats_view` always present; `"sim":true` appended while
simulating; crash events carry `source` `gps_decel`, `impact` or `simulated` (the `crash` command, or a deceleration found in `sim` speeds; the server stores these as tests and never sends alerts for them). Lat/lon now keep full
double precision (the UNO had ~7 significant digits).

### Diag line

Sent after boot, every 10 s, on OLED state changes (`oled_lost`, `oled_recovered`) and on request
(`status`, `diag`). It is not a reading and is never uploaded. Fields as on the UNO, with these
changes and additions (all after `free_ram`, before `i2c_err`):

| Field | Meaning |
|-------|---------|
| `free_ram` | Free heap in bytes (`ESP.getFreeHeap()`). Typically 150 000+ idle, lower while a TLS connection is open. Same key as on the UNO, where it was AVR RAM |
| `wifi` | `"off"` (cloud off or not configured), `"connecting"`, `"connected"` |
| `rssi` | Signal strength in dBm (negative) while connected, else `null` |
| `cloud` | `"off"` (not enabled or ssid/token/url missing), `"ready"` (configured, last upload ok or none yet), `"auth_failed"` (last reply was 401/403), `"error"` (last attempt failed: network, 5xx, 429, 400/413) |
| `uploads_ok` | Uploads the server accepted (HTTP 200) since boot |
| `uploads_failed` | Upload attempts that failed since boot (each retry counts) |
| `last_http` | HTTP status of the last reply received, `null` if none yet |

### Status lines

`boot` and `no_gps_data` as before. The uploader adds (printed by the main loop, so lines never
interleave): `wifi_connected`, `wifi_lost`, `upload_dropped` (HTTP 400/413, with `"http"`; for
telemetry at most once a minute), `auth_failed` (401/403, with `"http"`; uploads pause ~60 s),
`event_expired` (an event could not be delivered for 10 minutes), `event_queue_full`.
Bluetooth adds `ble_connected` (a phone linked) and `ble_disconnected`, printed by the main loop
like the others.

## Commands

Newline-terminated (`\n` or `\r\n`), at most 200 characters (longer: `ok:false "too long"`). The
original commands keep their `name()` form and are case-insensitive. The cloud commands take the
rest of the line after one space; only the command word is lower-cased, so SSIDs, passwords and
URLs keep their case.

| Command | Effect |
|---------|--------|
| `help()`, `status()`, `diag()`, `crash()`, `cancel()`, `sim(...)`, `selftest()` | unchanged from 1.2.0 |
| `ssid <name>` | Wi-Fi network name, spaces allowed, 1..32 bytes |
| `pass <password>` | Wi-Fi password, 0..63 bytes; `pass` alone = open network. Ends of the line are kept, so a password may contain or end with spaces |
| `token <64 lowercase hex>` | upload token from `admin:issueDeviceToken`; any other format: `ok:false "token must be 64 lowercase hex characters"` |
| `url <https://....convex.site>` | the deployment's site URL; must start with `https://`, a trailing `/` is removed, at most 95 characters |
| `cloud on` / `cloud off` | turn uploads on or off (default off). `on` needs ssid, token and url first (`ok:false "set ssid, token and url first"`) |
| `interval <10..3600>` | seconds between telemetry uploads (default 30); otherwise `ok:false "interval must be 10..3600"` |
| `config` (or `config()`) | ack, then a `config` line: `ssid`, `url`, `interval`, `cloud` ("on"/"off"), `token_set`, `pass_set` |
| `forget` | erase everything saved (NVS namespace `saferide`) and disconnect Wi-Fi |
| `prove(<nonce>)` | 2.2.0+. Prove that this board holds its upload token: ack, then `{"type":"proof","proof":"<64 hex>"}`. Nonce: 8..64 lowercase hex characters. Errors: `ok:false "no token set"`, `"nonce must be 8..64 hex characters"`. See "Bluetooth link check" below |
| `unbond` (or `unbond()`) | 2.3.0+. Forget every bonded phone: ack (`"cmd":"unbond"`), then the bonds are deleted and the current BLE link is dropped a moment later (after the ack has been sent). Also works over Bluetooth; this is what the phone app's "Forget device" sends. Afterwards a phone can only pair again in the 120 s pairing window after the next reset |

Settings are stored in flash (`Preferences`, namespace `saferide`) and survive resets. The
Wi-Fi password and the token are never printed anywhere: not in acks, `config`, `diag` or `help`.
`config` only says whether they are set. Anyone with USB access to the board can of course reflash
it or read its flash; treat the token like a device password and rotate it (issue a new one) if a
board is lost.

The acks for these commands use the same shape as the others (`{"type":"ack","cmd":"token","ok":true,"info":"saved"}`).

## Bluetooth LE

The firmware also sends every line it prints on USB serial to a phone over BLE, and accepts a
safe subset of the commands back. It uses the Nordic UART Service (NUS) so generic BLE terminal
apps work too:

| Item | UUID |
|------|------|
| Service | `6E400001-B5A3-F393-E0A9-E50E24DCCA9E` |
| RX: phone writes commands (write, write-without-response) | `6E400002-B5A3-F393-E0A9-E50E24DCCA9E` |
| TX: device notifies lines (notify) | `6E400003-B5A3-F393-E0A9-E50E24DCCA9E` |

- **Advertising.** Name `SafeRide-XXXX`, where `XXXX` is the last 2 bytes of the Bluetooth MAC in
  upper-case hex (for example `SafeRide-A1F4`). The NUS UUID is in the advertisement itself and the
  name is in the scan response, so scan by service UUID and read the name from the scan result.
  Advertising restarts after every disconnect. One phone at a time; a second connection is dropped.
- **Lines.** The TX stream is the same JSON lines as serial, each ending in `\n`. A line is cut into
  notifications of at most MTU - 3 bytes (20 bytes at the default MTU of 23; the firmware asks for
  247, so most phones end up with 100 to 244). Reassemble until `\n`. Notifications are only sent
  once the phone has subscribed to TX over an encrypted link; lines produced before that are not
  replayed. Sending never blocks the loop: if the phone cannot keep up, whole lines are dropped
  (a small queue holds about four full lines).
- **Commands.** Write the same text as on serial (`status()`, `interval 60`, ...) ending in `\n`,
  at most 200 characters, split across writes however the MTU requires. Replies are the usual `ack`
  lines (also visible on serial). Only these are accepted: `status`, `diag`, `config`, `cancel`,
  `crash` (a simulated crash, uploaded as a test event), `interval`, `forget`, `help`, `prove`, `unbond`. Everything
  else, in particular `ssid`, `pass`, `token`, `url`, `cloud`, `sim` and `selftest`, is answered
  with `{"type":"ack","cmd":"<word>","ok":false,"error":"not allowed over bluetooth"}`. Wi-Fi
  credentials and the upload token are therefore never accepted from, or sent over, the air.
  `forget` erases the cloud settings but not the Bluetooth bonds.
- **Security.** LE Secure Connections with bonding, "Just Works" (no display or keys on the
  board, so there is no protection against someone nearby pairing during the window: pair in a
  place you trust). The RX characteristic requires an encrypted link and writes from an unencrypted
  link are ignored. New bonds are only accepted during the first 120 s after boot
  (`BLE_PAIRING_WINDOW_MS`). Afterwards a peer that is not bonded is disconnected, and a bond that
  gets created anyway is deleted again. To pair another phone, reset the board and pair within 2
  minutes. The stack keeps 3 bonds by default (`CONFIG_BT_NIMBLE_MAX_BONDS`); to clear them, flash
  with "Erase All Flash Before Sketch Upload" enabled (this also erases the cloud settings).
  **A bond made in the pairing window is stored in flash and persists across reboots and power
  cycles until `unbond` removes it (or the board is reflashed with a full flash erase).** The phone
  app's "Forget device" sends `unbond` over the bonded link, which deletes all bonds and
  disconnects; after that, reset the board to open a new 120 s pairing window.
- **Bluetooth link check.** The advertised name comes from the Bluetooth MAC and says nothing
  about which device record on the server this board is, so the app cannot tell from the name. The
  board therefore answers `prove(<nonce>)` with HMAC-SHA256 of the nonce, keyed with the lowercase hex
  SHA-256 of its upload token (the hash the server stores). The app gets the nonce from
  `devices.linkChallenge` and hands the reply to `devices.verifyLink` (see `convex/README.md`); only
  a board that holds that device's token can pass. The token is never sent, and the proof cannot be
  turned back into it. Needs a stored token; works without Wi-Fi. Known-answer check for a real board:
  after `token` set to 64 times `ab` (`abab...ab`) and
  `prove(00112233445566778899aabbccddeeff)`, the reply is
  `874b66ea045f38222fac114a8e72dee333d79b7b566570097eee11ca05a90a58`. Re-provision the board with a
  throwaway token for this and issue a real one afterwards.
- **Status lines.** `ble_connected` and `ble_disconnected` appear on serial; they are also
  notified to the phone when it is already subscribed (so `ble_disconnected` normally only shows on
  serial).
- Wi-Fi and BLE share the ESP32's radio; uploads and notifications both keep working, but expect
  slightly lower throughput on both while the other is busy.

## Cloud upload

All networking runs in a FreeRTOS task pinned to core 0. The Arduino `loop()` (core 1) keeps
parsing GPS and only copies finished lines into queues, so a slow or dead network never delays
GPS parsing, the serial output or crash detection.

- **Telemetry** (the `gps` lines): a one-slot mailbox holds the newest line. Every `interval`
  seconds the task sends it to `POST {url}/device/telemetry`. Old telemetry is never queued and
  never retried: the server stamps arrival time as capture time, so a line older than ~5 s when it
  would be sent is dropped. **Simulated readings (`"sim":true`) are not uploaded**, the server
  rejects them ("Simulated readings are not stored.", HTTP 400) and sending them would only
  waste function calls. Lines are also not sent when there is no GPS data.
- **Events** (`crash`, `crash_cancelled`): an ordered queue of 8, sent to `POST {url}/device/event`
  before any telemetry. A failed event is retried with backoff (2 s doubling to 60 s) while
  keeping the order, so a `crash_cancelled` is never sent before its `crash`. Network errors,
  5xx and 429 are retried; 400/413 drop the event with an `upload_dropped` status; 401/403 print
  `auth_failed` and pause uploads ~60 s; an event is dropped after ~10 minutes of retries. Simulated
  crashes (`source:"simulated"`, including `crash()`) are uploaded and stored by the server as
  test events.
- **Wi-Fi**: station mode, non-blocking connect with backoff (10 s doubling to 60 s), reconnect
  on drop. After connecting, the clock is set from `pool.ntp.org` / `time.google.com`; uploads wait
  for it, because certificate validation needs the date.
- **TLS**: `WiFiClientSecure` with the CA bundle in `certs.h`. Certificates are always verified;
  `setInsecure()` is not used anywhere. The connection is kept open between uploads
  (`setReuse(true)`), so each upload does not redo the full handshake. Timeouts are 5 s.
- The OLED shows an indicator in the last column of the top line: blank = cloud off, `w` =
  connecting, `W` = connected, `!` = connected but uploads are failing.

### Setting it up

1. Create the device in Convex (for example with `scripts/setup-account.ts`, or the admin
   functions in `convex/admin.ts`) and have its owner pair it with a claim code. **Uploads are
   refused with 403 until the device is paired.** The token itself can be issued before pairing.
2. Provision the board over USB (PowerShell 7). It asks for the Wi-Fi password without echo,
   issues a fresh token (revoking the old one) and sends everything:

   ```
   .\scripts\provision-esp32.ps1 -Port COM5 -Ssid "MyWifi" -DeviceCode SR-DEMO-001
   .\scripts\provision-esp32.ps1 -Port COM5 -Ssid "MyWifi" -DeviceCode SR-DEMO-001 -Prod -SiteUrl https://<name>.convex.site
   ```

   The site URL defaults to `CONVEX_SITE_URL` in `.env.local`; it must be an `https://` address,
   so a local dev backend (`http://127.0.0.1:3211`) cannot be used from the board.
   The script never prints the token or the password.
3. Check with `diag`: `wifi` `connected`, `cloud` `ready`, `uploads_ok` growing, `last_http` 200.
   `last_http` 403 = not paired yet; 401 = wrong or revoked token.

By hand, from a serial terminal (`scripts/saferide-terminal.ps1`): `ssid MyWifi`, `pass ...`,
`token <hex>`, `url https://<name>.convex.site`, `cloud on`, `config`.

### Free-plan usage

Every upload is one Convex HTTP action plus the mutation it runs. At the default 30 s interval
one device makes 2,880 uploads a day, about 86,000 a month. That is at most about 175,000 function
calls if the action and mutation are counted separately, against the free plan's 1,000,000 a
month. At the 10 s minimum it is three times that, so use 10 s only for one or two devices.
Events are rare and add little. Telemetry is also only
sent while the device is on and has GPS data.

### TLS roots (`certs.h`)

`*.convex.site` currently chains leaf -> Google Trust Services WE1 -> GTS Root R4 (cross-signed
by GlobalSign Root CA). `certs.h` embeds GTS Root R1, GTS Root R4 and GlobalSign Root CA (R1),
with their SHA-256 fingerprints in the comment at the top. Update it when:

- uploads fail with a certificate error (`wifi` `connected`, but `cloud` `error` and no
  `last_http`, repeatedly) after Convex or its CDN changes certificate authority. Check with
  `openssl s_client -connect <name>.convex.site:443 -servername <name>.convex.site -showcerts` and
  add the new root;
- the GlobalSign Root CA expires on 2028-01-28 (GTS R1/R4 expire 2036-06-22). Remove it or replace it
  then; GTS roots alone are enough once the chain no longer relies on the cross-signature.

Get roots only from the CA's own repository (`https://pki.goog/repo/certs/`,
`https://pki.goog/roots.pem`, GlobalSign's certificate list), convert DER to PEM with
`openssl x509 -inform DER`, and compare the SHA-256 fingerprint with the CA's published value
before pasting. The board's clock must also be right, which NTP provides once Wi-Fi is up.

## Crash detection

Unchanged from the UNO firmware: GPS deceleration (a speed sample of at least 25.0 km/h followed by
one at most 5.0 km/h within 2500 ms, both with a valid fix, evaluated on each 1 s report), and
impact with an MPU-6050 at 0x68 found at boot (4.00 g or more, peak over the next 100 ms). After a
crash the rider has a 10 s cancel window (`CRASH_CANCEL_MS`): the OLED shows the alert and `cancel()`
is accepted only within it, after which the alert ends by itself and `cancel()` answers
`no active crash`. Separately, a 30 s cooldown (`CRASH_COOLDOWN_MS`) means no new crash is detected
within 30 s of the previous one. `crash()` still works at any time.

Emergency contacts are alerted by the server, not the device: it waits 15 s after the crash (the 10 s
cancel window plus 5 s of upload margin) before alerting them. A `crash_cancelled` that arrives
after that point sends the contacts an "alert cancelled" follow-up.

Limitations are as before: GPS-only detection is a 1 Hz heuristic, the impact threshold is
untuned, and this prototype must not be relied on for safety.
