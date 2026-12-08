# SafeRide ESP32-CAM firmware 0.2.0

Firmware for the **AI-Thinker ESP32-CAM** (OV2640, 4 MB PSRAM, microSD). It records the road
continuously to the SD card, listens to the Arduino UNO (GPS and crash events), forwards everything
to the rider's phone over Bluetooth LE, and uploads GPS, events and the crash video to the Convex
backend whenever the rider's phone hotspot is on.

**Prototype, not a certified safety device. Nothing here has run on hardware yet** (see the feature
matrix). The feasibility gate of the plan (3a: camera + SD + Wi-Fi/TLS + BLE together, memory and
fps measurements) is **still open**: do it before relying on any of this.

Never flash the old DevKit firmware (`firmware/archive/saferide_esp32_devkit/`) onto this board: its
GPIO16 and GPIO21/22 are PSRAM and camera pins here.

## Wiring

| From | To | Notes |
|---|---|---|
| UNO **D1** (hardware TX) | 1 k / 2 k divider, or a 5 V to 3.3 V level shifter, then **CAM U0R (GPIO3)** | default. Or GPIO13, see below |
| UNO GND | CAM GND | common ground is required |
| 5 V supply (2 A or more) | CAM 5V and GND | **not** the UNO's 3.3 V pin. The CAM peaks at 400 to 500 mA and brownouts show up as `"reset":"brownout"` in the boot line |
| microSD (FAT32) | CAM card slot | runs in 1-bit mode, so GPIO4, 12 and 13 stay free |

The UNO line is receive-only: the CAM never writes to the UNO. The UNO must output 5 V logic, so the
CAM pin needs the divider or shifter (the ESP32 pin is 3.3 V and not 5 V tolerant).

`PIN_UNO_RX` in `config.h` selects the pin:

* **3 (default, how the owner's board is wired).** The UNO lines arrive on UART0, the same port as
  the USB commands. One line reader runs on `Serial`: a line that starts with `{` and contains
  `"device":"SafeRide-UNO"` is a UNO line, anything else is a USB command. **Unplug the UNO wire
  from GPIO3 before flashing the CAM** (and while using a serial monitor for commands, the UNO's
  lines would otherwise mix in; they are consumed by the firmware, not echoed).
* **13.** UART2, receive only, 1024-byte RX buffer. USB stays free for flashing and commands.

Never use GPIO 0, 2, 4, 12, 14, 15 or 16 for anything else (boot strap, SD, flash LED, PSRAM).
Status and log lines always leave on UART0 TX (GPIO1) and over BLE.

## Flashing

Board `AI Thinker ESP32-CAM`, partition scheme `Huge APP (3MB No OTA/1MB SPIFFS)` (the board
always has PSRAM, no option needed). With an ESP32-CAM-MB base board just press upload. With a
USB-TTL adapter connect GPIO0 to GND, press reset, upload, remove the jumper and reset.

Compile from the command line (the user profile path contains a space, which breaks the core's
link step, so the Arduino data folder is moved through a `subst` drive):

```powershell
subst S: "$env:LOCALAPPDATA"
$env:ARDUINO_DIRECTORIES_DATA = 'S:\Arduino15'
arduino-cli compile --fqbn "esp32:esp32:esp32cam:PartitionScheme=huge_app" --build-path D:\arduino-build\saferide_cam firmware\saferide_cam
subst S: /d
```

Libraries: NimBLE-Arduino 2.x. Everything else (camera, SD_MMC, WiFi, HTTPClient, Preferences)
ships with the ESP32 Arduino core 4.x. No JSON library: the lines are scanned and printed by hand.

Build size (esp32 core 4.0.0, huge_app): 1,572,071 bytes of flash (49 % of 3 MB, so 51 % free)
and 82,696 bytes of static RAM (25 %). Heap at run time is UNVERIFIED (see the matrix).

## Provisioning

`scripts/provision-esp32.ps1 -Board cam` (added separately) sends over USB: `token`, `url`,
`cloud on`, and `ssid`/`pass` only if given. By hand:

```
token <64 hex characters>
url https://<deployment>.convex.site
cloud on
```

`cloud on` needs only token and url. Without an `ssid` the diag shows `"wifi":"no_ssid"` and the
CAM waits; the phone app hands over the hotspot name and password later over the bonded BLE link
(`ssid <name>`, `pass <password>`). Values are never echoed; `config` reports `ssid` and
`pass_set` only. The token never travels over BLE.

## Commands

One command per line, over USB serial (115200) or BLE (NUS). `word(args)` or `word args` forms,
same as the old firmware. Every command answers with an `ack` line.

| Command | Where | What |
|---|---|---|
| `help` | USB, BLE | the list |
| `status`, `diag` | USB, BLE | ack, then a `diag` line |
| `config` | USB, BLE | `ssid`, `url`, `interval`, `cloud`, `token_set`, `pass_set` (no secrets) |
| `token <hex>`, `url <https://...>` | **USB only** | cloud credentials |
| `ssid <name>`, `pass <password>` | USB, BLE | hotspot hand-over. `pass` alone clears (open network) |
| `cloud on\|off`, `interval <10-3600>`, `forget` | USB, BLE | cloud switch, telemetry interval, erase all cloud settings |
| `clips` | USB, BLE | one `clip_<state>` line per crash clip |
| `events` | **USB only** | same list. `events clear <boot>_<id>` deletes that crash's folder |
| `prove(<nonce>)` | USB, BLE | identity proof for the phone's link check (HMAC, never the token) |
| `unbond` | USB, BLE | forget all bonded phones |
| `pair` | **USB only** | reopen the 120 s pairing window (otherwise only the first 120 s after boot) |
| `cancel` | USB, BLE | within 10 s of an uncancelled UNO crash line: emits `crash_cancelled` (id, boot) to the cloud and BLE. Else `no active crash` |
| `crash` | USB, BLE | always `ok:false "crash() runs on the UNO"`: run `crash()` on the UNO so it follows the real path |
| `sim`, `selftest` | | not supported on the CAM |

## Line formats

All lines are `{"device":"SafeRide-CAM","fw":"0.2.0","type":...}` plus fields.

```
{"type":"status","status":"boot","reset":"poweron","uno_rx":3}
{"type":"status","status":"sd_ok","sd_total_mb":15193,"sd_free_mb":14980}
{"type":"status","status":"rec_segment","seq":123,"bytes":9123456,"frames":298,"fps":9.9}
{"type":"diag","event":"periodic","cam":"ok","sd":"ok","sd_free_mb":14980,"events_mb":27,"rec":"on","uno_link":true,
 "heap_int":61234,"heap_blk":45000,"psram_free":3120000,"wifi":"connected","rssi":-58,"cloud":"ready","ble":"connected",
 "uploads_ok":12,"uploads_failed":0,"last_http":200,"clips":0,"segments":12,"uptime_s":600}
{"type":"event","event":"crash_cancelled","id":3,"boot":42}
```

`status` values: `boot`, `sd_ok`, `sd_missing`, `sd_full`, `sd_write_error`, `cam_ok`, `cam_error`,
`rec_segment`, `rec_repaired`, `rec_pruned`, `uno_link_ok`, `uno_link_lost` (no valid UNO line for
5 s), `ble_connected`, `ble_disconnected`, `wifi_connected`, `wifi_lost`, `wifi_no_ssid`,
`auth_failed`, `upload_dropped`, `event_expired`, `event_queue_full`, `clip_marked`,
`clip_waiting`, `clip_uploading`, `clip_saved`, `clip_failed`, `clip_expired`.
`diag.wifi` is `off`, `no_ssid`, `connecting` or `connected`.

UNO lines (`gps`, `event`, `status`, `diag`, `ack`, up to 512 bytes) are forwarded unchanged over
BLE; `gps` goes to the telemetry mailbox, `event` to the ordered event queue, and a `crash` also
marks the recording. They are not echoed on USB.

## Recording and storage

* Format the card **FAT32** (32 KB clusters, SD Association formatter). exFAT is not supported.
* `/rec/NNNNNN.avi`: 30 s MJPEG AVI segments, VGA 640x480, about 10 fps, about 9 MB each. Own AVI
  writer (headers with placeholder sizes, 32 KB internal-RAM write buffer, `idx1` in PSRAM, header
  patched with the measured fps at close, fsync).
* Numbers continue from the highest one found in `/rec` and `/events` at boot (no flash writes).
* Boot repair: the newest `/rec` files with RIFF size 0 (power was cut) get their index and headers
  rebuilt (fps assumed 10); unreadable ones move to `/rec/broken/`.
* Below 1024 MB free the oldest `/rec` files are deleted until 1536 MB are free. `/events` is never
  deleted automatically.
* States: `sd_missing` (no card: recording off, retry every 5 s), `sd_write_error` (a write or
  fsync failed: file closed, card remounted, new segment), `sd_full` (under 256 MB and nothing
  deletable: recording off). Camera failures give `cam_error` and a retry every 5 s.
* Recording starts in `setup()` and never waits for the UNO, Wi-Fi or BLE. The brownout detector
  stays on; a brownout reset shows in the next boot line as `"reset":"brownout"`.

## Crash clip

1. The UNO `crash` line marks the segment being recorded (`clip_marked`).
2. When that segment closes it is renamed into `/events/<boot>_<id>/` with `event.json` (the UNO
   line, segment, offset, bytes and the upload state).
3. The clip task (core 0) uploads it when Wi-Fi is up, the clock is set and no event is waiting:
   `POST /device/clip-url {boot,id}`, then the file to the returned URL (`video/x-msvideo`), then
   `POST /device/clip {boot,id,storage_id,bytes,seq,offset_ms}`. An alert event always goes first:
   a running upload is aborted and retried.
4. Failures back off 30 s up to 10 min. 409 means already saved. 400 "Crash is too old" or a clip
   the server refuses is `expired`; 400 "No matching crash." is retried three times first (the
   event may not have arrived yet). 429 and 401/403 wait. State survives reboots.

A crash late in a segment keeps little of the aftermath; the next segment stays on the card until
loop deletion. The 18 MB per-segment cap keeps clips under the backend's 20 MB limit.

## Feature matrix

| Feature | Status |
|---|---|
| Camera init (AI-Thinker pins, VGA, JPEG q12, 2 PSRAM buffers), retry every 5 s | IMPLEMENTED (compiled) |
| MJPEG AVI writer, 30 s segments, measured-fps patch, fsync | IMPLEMENTED (compiled), playback in VLC UNVERIFIED |
| Boot repair, `/rec/broken`, sequence scan, loop deletion, sd_* states | IMPLEMENTED (compiled), UNVERIFIED on a real card |
| UNO line reader (GPIO3 shared with USB, or GPIO13), uno_link_ok/lost | IMPLEMENTED, UNVERIFIED |
| BLE NUS, bonding, allow-list with ssid/pass/clips/cloud, pair window | IMPLEMENTED (adapted from the DevKit firmware), UNVERIFIED on this board |
| Cloud: telemetry mailbox, ordered event queue, NTP, auth pause, health | IMPLEMENTED, UNVERIFIED |
| Crash clip mark, move, sidecar, upload, resume after reboot | IMPLEMENTED, UNVERIFIED |
| Camera fps (target about 10) and segment size | UNVERIFIED |
| Internal heap during the TLS handshake (target at least 30 KB minimum free) | UNVERIFIED |
| SD write timing at segment close (frame gap), first free-space call | UNVERIFIED |
| BLE + Wi-Fi + camera + SD coexistence, fps during an upload | UNVERIFIED |
| Brownout behaviour on the real supply | UNVERIFIED |
| CAM to UNO cancel wire, OTA, clip of the next segment | NOT IMPLEMENTED |
