# SafeRide --- System Architecture

**Project:** SafeRide\
**Version:** 3.0\
**Date:** 8 December 2026\
**Hardware baseline:** Arduino UNO (CH340 clone) + NEO-6M GPS + SSD1306 OLED + AI-Thinker ESP32-CAM (16 GB FAT32 microSD). No MPU-6050 is fitted.\
**Connection:** the UNO talks to the ESP32-CAM over one serial wire. The ESP32-CAM talks to the rider's phone over Bluetooth LE and to Convex over the phone's Wi-Fi hotspot (HTTPS).\
**Backend:** Convex (database, functions, HTTP endpoints, file storage, crons) with Clerk for sign-in\
**Repository scope:** backend, firmware and scripts only. The web dashboard lives in a separate frontend repository. The phone app is a separate project.

**Hardware status.** Nothing on the ESP32-CAM, and no UNO to CAM link, has been verified on hardware yet. The firmware compiles. See sections 2.3 and 8 and `docs/TEST_PLAN.md`.

------------------------------------------------------------------------

## 1. System overview

SafeRide is a crash-detection and video prototype for a rider. It has two boards.

-   The **Arduino UNO** reads the NEO-6M GPS, detects crashes from GPS
    deceleration, shows status on the OLED and prints one JSON line per
    second on its hardware serial port. It has no radio.
-   The **ESP32-CAM** records video to its microSD card in 30 s segments.
    It reads the UNO's lines, forwards them to the rider's phone over
    Bluetooth LE, and posts GPS, crash events and the crash video to
    Convex over Wi-Fi, whenever the rider's phone hotspot is on.

``` text
NEO-6M --9600 8N1--> UNO D2 (NeoSWSerial)
UNO: GPS parse, crash detect (GPS deceleration only), OLED, JSON lines @115200
UNO D1 (HW TX) --+--> 16U2/CH340 USB (laptop, optional)
                 +--> 1k/2k divider or 5V->3V3 shifter --> CAM U0R (GPIO3, default) or GPIO13

ESP32-CAM
  core 1  recTask  (prio 5)  OV2640 -> MJPEG -> /rec/NNNNNN.avi (30 s) on SD_MMC 1-bit
  core 1  loop()   (prio 1)  UNO line parser, BLE pump, commands, status out (USB U0 + BLE)
  core 0  cloudTask(prio 2)  Wi-Fi (rider hotspot), TLS, telemetry mailbox, ordered event queue
  core 0  clipTask (prio 1)  /events/* sidecars -> /device/clip-url -> PUT/POST file -> /device/clip
  core 0  NimBLE host + Wi-Fi stacks
        |BLE NUS (bonded, encrypted)            |HTTPS via hotspot
   Phone app (saferide-mobile)  ------------>  Convex (.convex.site HTTP actions, file storage)
   (forwards lines too: events.report / telemetry.ingest; duplicates resolved by (boot,id))
```

**Data path for a crash**

1.  The UNO prints a `crash` line. The CAM receives it.
2.  The CAM sends it to the phone over BLE and queues it for the cloud task.
3.  The CAM marks the segment that is being recorded.
4.  The cloud task posts it to `/device/event`. The phone also forwards it
    through `events.report`. The server stores it once, matched by device,
    `boot` and `id`.
5.  When the segment closes, it moves to `/events/<boot>_<id>/`.
6.  The clip task uploads it once Wi-Fi is up.
7.  If the rider does not cancel within 10 s, Convex alerts the device's
    emergency contacts about 15 s after the crash (section 5.2). The
    alert has no video.

### Operating limitation

The ESP32-CAM has Wi-Fi but no cellular modem, and the UNO has no radio.
Direct upload works only while the rider's phone hotspot is on and in
range. The rider has to switch the hotspot on by hand: Android 8+ and iOS
do not let an app do it. Outside that, the UNO keeps detecting crashes,
the OLED keeps updating and the CAM keeps recording to the card, but
nothing reaches the backend from the CAM.

The phone app (not built here) is the other path. A rider signs in with
the account the device is paired to, and the app connects to the CAM over
Bluetooth. It forwards telemetry and crash and cancel events to Convex
over mobile data through the same owner functions the dashboard uses
(`telemetry.ingest`, `events.report`). When the phone and the CAM both
deliver the same crash or cancel, Convex counts it once, so contacts get
one alert and one all-clear.

Telemetry is never queued: the server stamps the arrival time, so old
readings are not replayed. Crash and cancel events are queued and retried
for about 10 minutes.

------------------------------------------------------------------------

## 2. Hardware architecture

### 2.1 Main components

  -----------------------------------------------------------------------
  Component                           Role
  ----------------------------------- -----------------------------------
  Arduino UNO (CH340 clone,           Reads GPS, detects crashes, drives
  ATmega328P, 5 V, 2 KB RAM)          the OLED, prints JSON lines at
                                      115200 baud

  NEO-6M GPS module                   Satellite position, speed and UTC

  SSD1306 OLED (I2C, 0x3C)            Local GPS and crash status

  AI-Thinker ESP32-CAM (ESP32,        Records video, BLE link to the phone,
  4 MB flash, 4 MB PSRAM, OV2640)     Wi-Fi uplink to Convex

  16 GB microSD, FAT32                Video segments and kept crash clips.
                                      exFAT is not supported

  External 5 V supply, 2 A or more    Powers the ESP32-CAM only

  USB data cable                      UNO power, upload and serial
  -----------------------------------------------------------------------

No MPU-6050 is fitted. The UNO's impact code stays in the sketch but is
inactive and reports `imu:"none"`. Crash detection is GPS deceleration
only.

### 2.2 Pin table (target wiring and status)

Measured on the real board on 2026-12-08. Status says what is true now.

  ---------------------------------------------------------------------------------------------
  From                    To                         Purpose                  Status
  ----------------------- -------------------------- ------------------------ -----------------
  NEO-6M TX               UNO D2 (NeoSWSerial RX)    GPS data in              Working: 760 good
                                                                              NMEA sentences

  NEO-6M RX               not connected              (D3 reserved)            n/a

  OLED SDA / SCL          UNO A4 / A5                I2C                      Working: OLED
                                                                              found at 0x3C

  UNO D1 (TX)             1 k / 2 k divider, or a    Crash and GPS lines to   **Not fitted.**
                          5 V to 3.3 V shifter,      the CAM (default)        The board has no
                          then CAM U0R (GPIO3)                                level shifter.
                                                                              Not verified

  UNO D1 (TX)             same divider or shifter,   Alternative receive pin  Not used.
                          then CAM GPIO13            (UART2, USB stays free)  Not verified

  CAM U0T                 UNO D10                    Optional return path     Optional and
                                                                              unused

  UNO D10 / D11           nothing                    Must not be used for     Measured
                                                     the CAM                  floating, nothing
                                                                              live on them

  UNO GND                 CAM GND, GPS GND,          Common ground            Not verified
                          OLED GND

  External 5 V (2 A+)     CAM 5V and GND             CAM power                Not verified.
                                                                              Never the UNO
                                                                              3.3 V pin

  microSD (FAT32)         CAM card slot              Recording                Not verified.
                                                                              1-bit mode
  ---------------------------------------------------------------------------------------------

Rules for the link:

-   The UNO must not use D10/D11 software serial for the CAM.
    NeoSWSerial allows one listener and disables interrupts while it
    transmits, which corrupts GPS reception on D2. Use hardware TX (D1).
-   The CAM pin is 3.3 V and not 5 V tolerant. The UNO outputs 5 V, so a
    divider (D1, 1 k, U0R, 2 k to GND) or a level shifter is required.
-   The link is receive-only on the CAM. The CAM does not write to the UNO.
-   With GPIO3 (the default, `PIN_UNO_RX 3`) the UNO lines arrive on the
    same UART as USB. Unplug the wire from GPIO3 before flashing the CAM.
    GPIO13 avoids that.
-   Disconnect D1 from the CAM while uploading the UNO sketch (D1 is
    shared with the USB-serial chip).
-   Never use GPIO 0, 2, 4, 12, 14, 15 or 16 on the CAM for anything
    else (boot strap, SD, flash LED, PSRAM).

### 2.3 Power and ground checklist

-   [ ] Common ground between the UNO, GPS, OLED and CAM.
-   [ ] CAM 5V comes from the external supply, rated 2 A or more at 5 V.
        The CAM peaks around 400 to 500 mA with Wi-Fi, camera and SD
        together.
-   [ ] CAM 5V is never taken from the UNO 3.3 V pin.
-   [ ] The UNO is powered from USB or its own supply, separate from the
        CAM supply, with grounds joined.
-   [ ] A divider or level shifter sits between UNO D1 and the CAM
        receive pin.
-   [ ] GPS and OLED supply voltage matches each module's marking. Do not
        guess.
-   [ ] The microSD card is formatted FAT32 (32 KB clusters, SD
        Association formatter).
-   [ ] The USB cable carries data, not charge only.

The brownout detector stays enabled on the CAM. A brownout reset shows
in the next boot line as `"reset":"brownout"`.

### 2.4 Libraries and build

UNO (Arduino IDE or `arduino-cli`, FQBN `arduino:avr:uno`): `TinyGPSPlus`,
`SSD1306Ascii`, `NeoSWSerial`.

CAM (FQBN `esp32:esp32:esp32cam`, partition scheme `huge_app`):
`NimBLE-Arduino` 2.x. Camera, SD_MMC, WiFi, HTTPClient and Preferences
come with the ESP32 Arduino core. The CAM has no JSON library; lines are
scanned and printed by hand.

Build sizes are in each firmware README.

------------------------------------------------------------------------

## 3. Firmware architecture

Two programs, one for each board. Both print newline-delimited JSON at
115200 baud.

-   `firmware/saferide_uno/saferide_uno.ino`, version 1.3.0, device name
    `SafeRide-UNO`.
-   `firmware/saferide_cam/saferide_cam.ino`, version 0.2.0, device name
    `SafeRide-CAM`.

The earlier DevKit firmware is archived in `firmware/archive/`. It must
never be flashed on the ESP32-CAM (its GPIO16 and GPIO21/22 are PSRAM and
camera pins here).

### 3.1 UNO firmware 1.3.0

1.  Read the GPS on D2 (NeoSWSerial, 9600 baud) and parse it with TinyGPSPlus.
2.  Once a second, print a `gps` line with fix, position, speed,
    satellites, HDOP, fix age and GPS UTC.
3.  Detect crashes (section 3.4) and print `crash` and `crash_cancelled`
    event lines with a boot counter.
4.  Show status on the OLED. Keep running if the OLED is missing.
5.  Accept commands on serial (`help status diag crash cancel sim selftest`).
6.  Report diagnostics every 10 s.

Lines are streamed with `Serial.print(F(...))` pieces. There is no line
buffer on the AVR. Global RAM use is 57 % and flash 79 %.

The boot counter lives in EEPROM (bytes 0-1 magic `0x5A52`, bytes 2-3 the
uint16 count). It goes up once per power-up. `boot` plus `id` identifies
a crash across restarts, because `id` restarts at 1 each boot.

### 3.2 ESP32-CAM firmware 0.2.0

  -----------------------------------------------------------------------
  Part                Files               What it does
  ------------------- ------------------- -------------------------------
  Recorder            `camera`, `avi`,    OV2640 at VGA, JPEG quality 12,
                      `storage`,          about 10 fps. Writes 30 s MJPEG
                      `recorder`          AVI segments to `/rec/NNNNNN.avi`
                                          with an own AVI writer. Repairs
                                          unfinished files at boot. Deletes
                                          the oldest segments below 1024 MB
                                          free, until 1536 MB. Starts in
                                          `setup()` and never waits for the
                                          UNO, Wi-Fi or BLE

  UNO link            `link`              Reads UNO lines (on UART0 shared
                                          with USB by default, or UART2 on
                                          GPIO13). Accepts a line only if it
                                          starts with `{` and carries
                                          `"device":"SafeRide-UNO"`. Reports
                                          `uno_link_lost` after 5 s of
                                          silence

  BLE                 `ble`               Nordic UART service, bonded and
                                          encrypted. 120 s pairing window,
                                          up to 3 bonds. Allows `ssid`,
                                          `pass`, `clips` and `cloud` over
                                          BLE. `token`, `url`, `events
                                          clear` and `pair` are USB only

  Cloud               `cloud`, `certs.h`  Wi-Fi to the rider's hotspot, NTP,
                                          TLS with embedded roots. Latest
                                          telemetry in a one-slot mailbox,
                                          events in an ordered queue (depth
                                          8, backoff 2 s to 60 s, give up
                                          after 10 min). Pauses on 401/403

  Clip                `clip`              Keeps the crash segment and
                                          uploads it (section 3.5)

  Health              `cloud`             Posts camera, SD and UNO-link
                                          state to `/device/health` every
                                          60 s and on change
  -----------------------------------------------------------------------

**Hotspot hand-over.** `cloud on` needs only a token and a URL, both set
over USB. Without an `ssid`, `diag.wifi` shows `no_ssid` and the CAM
waits. The phone app sends `ssid <name>` and `pass <password>` over the
bonded BLE link. The values are never echoed. `config` reports `ssid` and
`pass_set` only. The upload token never travels over BLE.

**Commands the CAM refuses.** `crash` answers `ok:false "crash() runs on
the UNO"`, so a test crash follows the real path from the UNO. `sim` and
`selftest` are not supported.

### 3.3 Serial protocol

One JSON object per line, ending in `\n`, at 115200 baud. Every line has
`device`, `fw` and `type`. Floating-point values are illustrative only,
not a live location.

**UNO 1.3.0 lines**

``` text
{"device":"SafeRide-UNO","fw":"1.3.0","type":"status","status":"boot","boot":42}
{"device":"SafeRide-UNO","fw":"1.3.0","type":"gps","fix":true,"lat":9.146440,"lon":77.831640,"speed_kmph":32.4,"satellites":7,"sats_view":11,"hdop":1.2,"age_ms":450,"utc":"2026-12-07T16:20:31Z"}
{"device":"SafeRide-UNO","fw":"1.3.0","type":"gps","fix":false,"satellites":0,"sats_view":null,"hdop":null,"age_ms":null,"utc":null}
{"device":"SafeRide-UNO","fw":"1.3.0","type":"event","event":"crash","id":3,"boot":42,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.146440,"lon":77.831640,"fix_age_ms":800,"utc":"2026-12-07T16:20:31Z"}
{"device":"SafeRide-UNO","fw":"1.3.0","type":"event","event":"crash_cancelled","id":3,"boot":42}
```

New in 1.3.0:

-   `utc` (`"YYYY-MM-DDTHH:MM:SSZ"`) on `gps` and `crash` lines. It is the
    GPS date and time when both are valid and under 2000 ms old, else
    `null`.
-   `boot` on every `event` line and on the `boot` status line.
-   `fix_age_ms` on `crash`: how old the last valid fix was. Over 300000
    ms (5 min), `lat` and `lon` are `null` and `fix_age_ms` is kept, so
    the server knows a fix once existed.
-   A 10 s cancel window and a 30 s cooldown (section 3.4).

Other UNO line types: `status` (`no_gps_data`), `diag` (`oled`, `imu`,
`gps_chars`, `gps_ok`, `gps_bad`, `uptime_s`, `free_ram`, `i2c_err`) and
`ack`. Field details are in `firmware/saferide_uno/README.md`. Simulated
lines carry `"sim":true`, are never uploaded, and the server refuses them.

**CAM lines**

``` text
{"device":"SafeRide-CAM","fw":"0.2.0","type":"status","status":"boot","reset":"poweron","uno_rx":3}
{"device":"SafeRide-CAM","fw":"0.2.0","type":"status","status":"sd_ok","sd_total_mb":15193,"sd_free_mb":14980}
{"device":"SafeRide-CAM","fw":"0.2.0","type":"status","status":"rec_segment","seq":123,"bytes":9123456,"frames":298,"fps":9.9}
{"device":"SafeRide-CAM","fw":"0.2.0","type":"diag","event":"periodic","cam":"ok","sd":"ok","sd_free_mb":14980,"events_mb":27,"rec":"on","uno_link":true,"heap_int":61234,"heap_blk":45000,"psram_free":3120000,"wifi":"connected","rssi":-58,"cloud":"ready","ble":"connected","uploads_ok":12,"uploads_failed":0,"last_http":200,"clips":0,"segments":12,"uptime_s":600}
{"device":"SafeRide-CAM","fw":"0.2.0","type":"event","event":"crash_cancelled","id":3,"boot":42}
```

`status` values: `boot`, `sd_ok`, `sd_missing`, `sd_full`,
`sd_write_error`, `cam_ok`, `cam_error`, `rec_segment`, `rec_repaired`,
`rec_pruned`, `uno_link_ok`, `uno_link_lost`, `ble_connected`,
`ble_disconnected`, `wifi_connected`, `wifi_lost`, `wifi_no_ssid`,
`auth_failed`, `upload_dropped`, `event_expired`, `event_queue_full`,
`clip_marked`, `clip_waiting`, `clip_uploading`, `clip_saved`,
`clip_failed`, `clip_expired`. `diag.wifi` is `off`, `no_ssid`,
`connecting` or `connected`.

UNO lines (up to 512 bytes) are forwarded unchanged over BLE. `gps` goes
to the telemetry mailbox, `event` to the ordered event queue, and a
`crash` also marks the recording. They are not echoed on USB.

**Commands.** One command per line over USB serial or BLE. The full list
and where each is allowed is in each firmware README. Every command gets
an `ack` line. Secrets (`token`, Wi-Fi password) are never echoed.

**Protocol rules**

-   One complete JSON object per line.
-   Use `null` or omit unavailable values. Never present a stale position
    as current. Use `fix_age_ms`.
-   The consumer rejects malformed lines and ignores unrelated text.
-   Simulated lines carry `sim:true` and are never uploaded.

The parser and its tests are in `scripts/protocol/` (`serialProtocol.ts`,
`telemetryValidation.ts`, `parser.test.ts`). They are the shared contract
with the app. They accept 1.3.0 lines and still accept 1.0.0, 1.2.0 and
ESP32 2.3.0 lines.

### 3.4 Crash detection

GPS deceleration only. A crash is flagged when GPS speed drops from at
least 25 km/h to 5 km/h or less between two reports at most 2.5 s apart.
Both samples need a valid fix. The UNO evaluates this once per second.

-   **10 s cancel window.** After a crash the alert is active for 10 s.
    `cancel()` is accepted only then. The OLED shows `CRASH DETECTED`.
    After 10 s the alert ends by itself.
-   **30 s cooldown.** No new crash is detected for 30 s after one, so one
    fall does not make several events. `crash()` (a test) still works.
-   **Impact path.** It exists in the sketch for an MPU-6050 and is
    inactive. The board has no IMU, and the UNO reports `imu:"none"`.
-   **Cancelling.** The rider cancels from the phone app over BLE. The CAM
    accepts `cancel` within 10 s of an uncancelled UNO crash line and
    sends `crash_cancelled` (with `id` and `boot`) to the cloud and BLE.
    The UNO does not see this. Its OLED alert ends on its own after 10 s.
    There is no CAM to UNO wire.

### 3.5 Crash clip pipeline

1.  The UNO `crash` line marks the segment being recorded
    (`clip_marked`), with the offset into the segment.
2.  When that segment closes, it is renamed into
    `/events/<boot>_<id>/` with an `event.json` sidecar (the UNO line,
    segment, offset, bytes, upload state). `/events` is never deleted
    automatically. `events clear <boot>_<id>` over USB removes one.
3.  The clip task (core 0) runs when Wi-Fi is up, the clock is set and no
    event is waiting:
    -   `POST /device/clip-url {boot,id}` returns an upload URL.
    -   The file is posted to that URL as `video/x-msvideo`.
    -   `POST /device/clip {boot,id,storage_id,bytes,seq,offset_ms}`
        attaches it to the crash.
4.  An alert event always goes first. A running upload is aborted and
    retried.
5.  Failures back off from 30 s to 10 min. 409 means already saved. A
    crash too old for a clip is `expired`. A 400 "No matching crash." is
    retried three times first. State survives reboots.
6.  A segment is capped at 18 MB so a clip stays under the backend's 20 MB
    limit.

Each state change prints a `clip_*` line. The `clips` command lists them.

------------------------------------------------------------------------

## 4. Dashboard (separate frontend repository)

The web dashboard (Vite/React, Web Serial, Leaflet map) was removed from
this repository, along with `index.html`, `gps.html` and the GitHub
Pages workflow. It lives in a separate frontend repository and stays
there (the planned merge was closed on 2026-12-08). This repository does
not host or build any UI.

The dashboard uses this backend through Convex functions:

-   **Live queries:** `devices.list` (all of the owner's devices; `devices.mine`
    is the first) and `devices.status` for the signed-in owner's devices and
    latest state, `telemetry.history` (only if history is on), and
    `events.recent` for crash events.
-   **Mutations:** `devices.claim` (pair with a claim code),
    `devices.release` (forget a device and wipe what it holds for the
    owner), `devices.updateSettings` (history and retention),
    `devices.issueUploadToken` (issue a device upload token), and
    `devices.linkChallenge` / `devices.verifyLink` (prove that a Bluetooth
    device is the physical device of a record).
-   **Browser forwarding path:** the dashboard can read the USB serial
    stream with Web Serial and forward lines with `telemetry.ingest` and
    `events.report`. This path still exists and is secondary to the
    device's own upload and the phone path.

**Browser requirement:** Web Serial needs a compatible Chromium-based
desktop browser (commonly Chrome or Edge) and a secure context (HTTPS, or
localhost in development). It is needed only for the browser forwarding
path.

Function contracts are in `convex/README.md`. UI behaviour (map, status
panels, preview mode) is documented and tested in the frontend
repository.

### Frontend work needed: NOT built

These items are for the phone app (`saferide-mobile`, Expo). The app
already has BLE pairing (scan `SafeRide-`, claim code or QR, `prove()`
link check), live lines, the crash countdown, cancel, send-now, contacts
and the rider profile. The CAM keeps the same BLE protocol. **None of the
items below is built.**

1.  **Hotspot hand-over.** A new onboarding step after pairing, also in
    device settings. The rider types the hotspot name and password once
    (apps cannot read them). The app sends `ssid` and `pass` over the
    bonded link and confirms with `config` (`ssid`, `pass_set`). It
    explains how to switch the hotspot on.
2.  **Hotspot reminder banner** when CAM `diag.wifi` is not `connected`
    while a clip is `waiting`, or at each ride start.
3.  **Crash clip on the event.** Upload state from the CAM `clip_*` lines
    or `has_clip` / `clip_requested_at` from `events.recent`. Play with
    `events.clipUrl`. "Delete clip" calls `events.deleteClip`. Show
    "Kept until <date>" from `expires_at`.
4.  **Board health banners** on Home from BLE `diag` and `devices.status`:
    camera recording or error, SD missing, full or write error, UNO not
    connected, no GPS fix.
5.  **Event details.** "Last known position, N min old" from
    `position_age_ms`. Crash time from `device_time`. An Acknowledge
    button calling `events.acknowledge`, showing `acknowledged_at`.
6.  **Cancel.** The crash screen sends `cancel()` to the CAM and always
    also calls `events.report` with `crash_cancelled`, `id` and `boot`.
7.  **Demo panel crash.** `crash` over BLE now returns `ok:false`
    "crash() runs on the UNO". The demo screen must say so or use the
    simulated link only.
8.  **Protocol sync.** Add `utc`, `fix_age_ms`, `boot`, the `SafeRide-CAM`
    name, the CAM status values and `diag` fields to the app's protocol
    types, with tests.
9.  **Device settings.** Camera status, SD free space, protected clips
    (`clips` command), hotspot name.
10. **Lost device.** "Revoke device access" calling
    `devices.revokeUploadTokens`.
11. **Mock data.** A persistent "Demo mode" banner on Home, Location and
    Rides when the backend is the mock one. The demo panel flag off for
    release builds.
12. **Data layer.** Add `clipUrl`, `deleteClip`, `acknowledge` and the new
    fields to the app's types, Convex client and mock store.

------------------------------------------------------------------------

## 5. Repository structure

``` text
saferide/
├── convex/                 backend: schema, functions, http.ts, crons, tests
├── firmware/
│   ├── saferide_uno/       Arduino UNO sketch 1.3.0 and README
│   ├── saferide_cam/       ESP32-CAM firmware 0.2.0 and README
│   │   ├── saferide_cam.ino
│   │   ├── camera, avi, storage, recorder   recording
│   │   ├── link, ble, cloud, clip, out      UNO link, BLE, upload
│   │   └── certs.h, config.h                embedded root CAs, pins and limits
│   └── archive/
│       ├── README.md       "never flash on the ESP32-CAM"
│       └── saferide_esp32_devkit/   DevKit firmware 2.3.0, reference only
├── scripts/
│   ├── provision-esp32.ps1 issue a token and write config over USB (-Board cam|devkit)
│   ├── protocol/           serialProtocol.ts, telemetryValidation.ts, parser.test.ts
│   └── migrate/            one-off Supabase to Convex data copy
├── docs/
│   ├── ARCHITECTURE.md
│   ├── TEST_PLAN.md
│   └── FUTURE_CHANGES.md
├── .github/workflows/
│   ├── test.yml            PRs: typecheck + npm test (Node 24)
│   └── deploy.yml          push to main: npx convex deploy
├── package.json            npm test, npm run typecheck
└── README.md
```

The scripts folder also holds the device test, serial capture, pairing
label and account setup helpers.

### 5.1 Backend (Convex + Clerk)

The backend is Convex with Clerk for sign-in. Run it with `npx convex
dev`; test it with `npm test` and `npm run typecheck`. Function
contracts, endpoints, retention and quota numbers are in
`convex/README.md`. In short:

**Device HTTP path.** `convex/http.ts` exposes, on the deployment's
`.convex.site` URL, all with `Authorization: Bearer <token>` and a body
of at most 2 KB:

  ----------------------------------------------------------------------
  Endpoint                      Purpose
  ----------------------------- ----------------------------------------
  `POST /device/telemetry`      Latest reading

  `POST /device/event`          Crash and cancel events

  `POST /device/clip-url`       One-off upload URL for a crash's clip

  `POST /device/clip`           Attach the uploaded file to the crash

  `POST /device/health`         Camera, SD and UNO-link state
  ----------------------------------------------------------------------

The ingest and report code is shared with the owner's `telemetry.ingest`
and `events.report`, so history opt-in, retention, validation and privacy
rules are the same on every path.

**Upload tokens.** 32 random bytes, hex encoded. Only the SHA-256 hash is
stored. One live token per device. A device must be paired by its owner
before uploads are accepted (403 until then).

**Stored data.** Latest state only by default. History is opt-in with 1 to
90 days kept. Crash events are stored for the owner only. Every query and
mutation checks that the caller owns the device.

**Events.** A crash event carries optional `boot`, `fix_age_ms` and `utc`.
With `boot`, a repeat is matched by device, `boot` and `id`. The owner can
`events.acknowledge` an event.

**Clips and health.** Clips go to Convex file storage, are visible to the
owner only (`events.clipUrl`), and are deleted after 30 days, on
`events.deleteClip` or when the device is released. Orphan uploads are
deleted after 2 hours. Health is shown in `devices.status`. File storage
is limited to 1 GB on the free plan (about 110 clips of 9 MB); see
`convex/README.md`.

**CI and deploy.** `.github/workflows/test.yml` runs typecheck and `npm
test` on pull requests (Node 24). `.github/workflows/deploy.yml` runs
`npx convex deploy` on pushes to `main`, using the `CONVEX_DEPLOY_KEY`
secret.

### 5.2 Crash alerts

When a real crash (source `gps_decel` or `impact`) is stored, Convex
schedules an alert for 15 s later: the 10 s cancel window plus 5 s for the
cancel to arrive.

```
crash event stored -> wait 15 s -> still not cancelled?
    yes -> email (Resend) + Telegram message to every active emergency
           contact: time, map link, speeds, position age, rider's medical info
    no  -> nothing is sent
cancel arrives after the alert went out -> "alert cancelled" follow-up
```

-   **Contacts.** Up to 5 per device. They opt in first, by email link or
    Telegram bot link.
-   **Location.** The crash's position, or the last known position when the
    crash had no fix and that position is under 30 minutes old. When the fix
    was over 2 minutes old, the alert says so.
-   **No video.** Alerts carry no clip and no link to one.
-   **Tests.** Simulated crashes never alert anyone. At most 3 alerted
    crashes per device per 10 minutes.
-   **Logs.** Every message attempt is recorded in `alertDeliveries` for 90
    days.

See `convex/README.md`, "Crash alerts", for setup.

------------------------------------------------------------------------

## 6. Safety, privacy, and reliability

SafeRide is a prototype and must not be represented as a certified
vehicle safety or emergency-response system.

-   Do not use the app or the boards' controls while riding.
-   GPS can be inaccurate, delayed, or unavailable indoors and in
    obstructed areas. Show the age of the latest fix.
-   Never treat a missing GPS fix as a confirmed stationary location.
-   Do not claim the device can be tracked remotely unless something
    connects it to the internet: the rider's hotspot, or the paired phone.
-   Do not expose a public dashboard containing a rider's live location.
    Obtain consent before collecting or sharing anyone's location.
-   A crash alert goes out only if the crash event reaches Convex, through
    the CAM over the hotspot or through the paired phone. Delivery depends
    on email and Telegram and is not guaranteed. Contacts are told to call
    the rider and, if they cannot reach them, emergency services. An event
    that cannot be delivered within about 10 minutes is dropped.
-   Keep demonstration coordinates visibly labelled as simulated.
-   Do not make emergency-response promises without a tested, supported
    communications service.

**Hotspot hand-over.** The hotspot name and password go from the phone to
the CAM only over the bonded, encrypted BLE link. The CAM accepts BLE
writes only on an encrypted link, and new bonds only inside the 120 s
pairing window (3 bonds at most). The values are stored in NVS and are
never echoed: `config` shows `ssid` and `pass_set` only. NVS is not
encrypted in this version, so someone who can dump the flash could recover
them. The hotspot is switched on by the rider by hand.

**Upload token.** Shown once when issued. The server stores only its
SHA-256 hash. It is set over USB only and never travels over BLE. Firmware
and scripts never print it. If a device is lost, revoke it
(`devices.revokeUploadTokens` or `admin:revokeDeviceTokens`): uploads then
fail with 401.

**Video privacy.**

-   The card records continuously, in 30 s segments, and loop-deletes the
    oldest. Anyone holding the card can read the recent footage.
-   Only the crash segment is uploaded (about 9 MB). Nothing else leaves
    the card.
-   Clips are visible to the owner only, are never sent to contacts, and
    are never in an alert.
-   A clip is deleted after 30 days, when the owner deletes it, or when
    the device is released.
-   Footage may show other people. Tell riders and anyone filmed where
    local rules require it.

**Other.** TLS uses embedded root CAs and always verifies the server.
`firmware/archive/` holds a DevKit build that must not be flashed on the
CAM.

------------------------------------------------------------------------

## 7. End-to-end test plan

The full checklist is in `docs/TEST_PLAN.md`. It runs in stages per
board:

1.  **UNO.** Boot, boot counter, GPS fix with UTC, crash timing, OLED.
2.  **CAM recorder.** Camera and SD, 30 s segments, power loss, card
    removal, full card.
3.  **CAM link, BLE, cloud and clip.** UNO link, pairing, hotspot
    hand-over, crash upload, cancel, brownout.
4.  **Backend.** Convex tests, pairing, endpoints, alerts, clips, health.

Hardware tests (H1 to H15) use a Convex dev deployment only, and contacts
pointed at test addresses, so no real alert goes out.

UI checks belong to the frontend and app repositories.

------------------------------------------------------------------------

## 8. Known limitations and future upgrades

### Current version

-   **GPS-only crash detection** at 1 Hz. A hard stop from 25 km/h looks
    like a crash, GPS speed is noisy and lags, and a crash that does not
    drop the speed that fast is missed. There is no IMU.
-   **A crash late in a segment** leaves little of the aftermath in the
    uploaded clip. The next segment stays on the card until loop deletion.
-   **The hotspot must be switched on manually.** With it off, events
    queue for about 10 minutes and then drop. Clips wait on the card.
-   **No cancel wire from the CAM to the UNO.** A cancel from the phone
    stops the alert in the cloud; the UNO OLED alert ends on its own after
    10 s.
-   **Feasibility gate 3a is open.** Camera, SD, Wi-Fi/TLS and BLE have not
    been measured together: free internal heap during a TLS handshake
    (target 30 KB or more), fps while uploading (target 80 % or more of the
    no-network fps), flash headroom.
-   **Nothing on the ESP32-CAM is verified on hardware.** That covers the
    recorder, the UNO link (no level shifter fitted yet), BLE, cloud,
    clips and power. The UNO CAM link is also unverified.
-   No cellular connection, no OTA update, provisioning needs USB for the
    token, and the Wi-Fi password and token are in NVS without encryption.
-   No guaranteed emergency alert delivery.
-   Convex free plan: 1 GB of file storage and 1 GB of egress a month.

### Possible future versions

See `docs/FUTURE_CHANGES.md`: a CAM to UNO cancel wire, OTA for the CAM,
uploading the next segment after a crash, a per-device clip cap, a
cellular modem, NVS and flash encryption, and a root CA rotation plan.

------------------------------------------------------------------------

## 9. Final architecture summary

**Primary data path:**

`NEO-6M GPS → Arduino UNO (crash detection, JSON lines) → serial → ESP32-CAM → Bluetooth LE → phone app → Convex`

`ESP32-CAM → Wi-Fi (rider's hotspot), HTTPS → Convex /device/telemetry, /device/event, /device/health`

**Crash video:**

`ESP32-CAM microSD (30 s segments) → crash segment kept in /events → /device/clip-url → Convex file storage → /device/clip → owner-only, 30 days`

**Secondary path:**

`UNO → USB serial → laptop → Web Serial → dashboard → Convex (telemetry.ingest, events.report)`

The UNO detects crashes. The ESP32-CAM records, relays and uploads.
Convex stores what the owner opted into, alerts contacts when a crash is
not cancelled, and keeps clips for the owner only. The ESP32-CAM and its
link to the UNO are unverified on hardware.
