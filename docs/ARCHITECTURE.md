# SafeRide --- Complete System Architecture

**Project:** SafeRide\
**Version:** 2.0\
**Date:** 4 December 2026\
**Hardware baseline:** ESP32 DevKit + NEO-6M GPS module + SSD1306 OLED display + optional MPU-6050\
**Connection:** Wi-Fi (HTTPS to Convex) and USB serial (power, programming, JSON lines)\
**Backend:** Convex (database, functions, HTTP endpoints, crons) with Clerk for sign-in\
**Repository scope:** backend and firmware only. The web dashboard lives in a separate frontend repository.

------------------------------------------------------------------------

## 1. System overview

SafeRide is a GPS monitoring and crash-detection prototype. The ESP32
reads location data from the NEO-6M GPS receiver, detects crashes from
sudden deceleration, displays a compact status on the OLED, and prints
structured telemetry as JSON lines over USB serial. When Wi-Fi and
cloud upload are configured, the ESP32 also posts its latest reading and
every crash event directly to the Convex backend over HTTPS, with no
laptop in the loop.

``` text
                    SATELLITES
                        |
                        v
                 +-------------+
                 | NEO-6M GPS  |      +-------------------+
                 +-------------+      | MPU-6050 (option) |
                        |             +-------------------+
                 UART2 serial data             | I2C
                        v                      v
+----------------+  I2C   +------------------------------+
|  OLED display  |<------>|            ESP32             |
|  local status  |        | core 1: GPS, crash detection |
+----------------+        |         telemetry, USB serial|
                          | core 0: Wi-Fi + HTTPS task   |
                          +------------------------------+
                              |                    |
                  USB serial (115200)        Wi-Fi, HTTPS
                  JSON lines, commands               |
                              |                      v
                              v          +-------------------------+
                     +---------------+   | Convex deployment       |
                     | Laptop        |   | POST /device/telemetry  |
                     | (optional)    |   | POST /device/event      |
                     +---------------+   +-------------------------+
                              |                      |
                      Web Serial API         live queries
                              |                      |
                              v                      v
                     +-----------------------------------------+
                     | SafeRide dashboard (frontend repository)|
                     +-----------------------------------------+
```

### Important operating limitation

The ESP32 has Wi-Fi but no cellular connectivity. Direct upload works
only while the device is within range of a Wi-Fi network it has been
given credentials for, for example a home network or a phone hotspot.
Outside Wi-Fi coverage the device keeps reading GPS, running crash
detection, driving the OLED and printing JSON lines over USB, but
nothing reaches the backend. There is no store-and-forward of telemetry:
the server stamps the arrival time, so old readings are never replayed.
Crash and cancel events are queued and retried, but only for about 10
minutes.

The USB path remains. A laptop can read the serial stream with the Web
Serial API and forward it to Convex through the dashboard. This is now a
secondary path.

The planned mobile app (not built yet) will be the main path on the
road. A rider signs in on their phone with the same account the device
is paired to, and the app connects to that device. It then forwards
telemetry and crash and cancel events to Convex over the phone's mobile
data, through the same owner functions the dashboard uses
(`telemetry.ingest`, `events.report`). Crash alerts go out the same way
whichever path a crash arrives by, so the device does not need Wi-Fi of
its own while the phone is with it. When both paths deliver the same
crash or cancel, Convex counts it once (same device, id and readings
within 10 minutes), so contacts get one alert and one all-clear.

Without the phone and without Wi-Fi, tracking would require a cellular
modem (see section 8).

------------------------------------------------------------------------

## 2. Hardware architecture

### 2.1 Main components

  -----------------------------------------------------------------------
  Component                           Role
  ----------------------------------- -----------------------------------
  ESP32 DevKit (generic, FQBN         Reads GPS data, detects crashes,
  `esp32:esp32:esp32`)                updates the OLED, prints telemetry
                                      over USB and uploads it over Wi-Fi

  NEO-6M GPS module                   Receives satellite navigation data
                                      and provides location/time
                                      information

  SSD1306 OLED display (I2C, 0x3C)    Shows local GPS, crash and Wi-Fi
                                      status

  MPU-6050 (I2C, 0x68), optional      Adds peak acceleration (g) to crash
                                      detection

  Mini breadboard                     Holds connections where required

  USB data cable                      Powers/programs the ESP32 and
                                      carries serial data to a laptop

  Wi-Fi network or phone hotspot      Carries HTTPS uploads to Convex
  -----------------------------------------------------------------------

### 2.2 Connection plan

The following is the intended logical pin mapping. Check the labels on
the exact breakout boards before applying power; NEO-6M carrier boards
and OLED modules can differ.

  -----------------------------------------------------------------------
  Module pin              ESP32 pin               Purpose
  ----------------------- ----------------------- -----------------------
  GPS TX                  GPIO16 (RX2)            GPS data into the ESP32
                                                  (UART2 receive)

  GPS RX                  GPIO17 (TX2), optional  Only needed to send
                                                  commands to the GPS

  GPS GND                 GND                     Common ground

  GPS VCC                 Supply specified on the Power
                          GPS carrier board       

  OLED SDA                GPIO21                  I2C data

  OLED SCL                GPIO22                  I2C clock

  OLED GND                GND                     Common ground

  OLED VCC                Supply specified on the Power
                          OLED board              

  MPU-6050 SDA/SCL        GPIO21 / GPIO22         Shares the I2C bus with
  (optional)                                      the OLED

  MPU-6050 GND / VCC      GND / supply specified  Common ground and power
                          on the board            
  -----------------------------------------------------------------------

**Notes** - GPS TX → ESP32 GPIO16 is the receive path used by the
ESP32. - GPS RX (GPIO17) is not required for basic one-way GPS reading
and can remain disconnected. - ESP32 logic is 3.3 V. NEO-6M modules with
an onboard regulator can be powered from 5 V/VIN, and their TX output
is 3.3 V, which is safe for the ESP32 input. Do not guess the supply
voltage of the GPS, OLED or MPU-6050; follow the markings and
documentation for the exact modules. - The ESP32, GPS module, OLED and
MPU-6050 must share a common ground. - The USB cable must support data,
not charging only.

### 2.3 Libraries

The firmware uses: - `TinyGPSPlus` --- parses NMEA GPS sentences. -
`SSD1306Ascii` --- drives the OLED. - `Wire` --- I2C communication. -
`WiFi`, `WiFiClientSecure`, `HTTPClient` and `Preferences` --- included
with the ESP32 Arduino core (`esp32:esp32`), nothing extra to install.

Install `TinyGPSPlus` and `SSD1306Ascii` from the Arduino Library
Manager. The OLED controller and dimensions must be confirmed from the
actual display module before finalising its library configuration.

------------------------------------------------------------------------

## 3. Firmware architecture

The firmware is `firmware/saferide_esp32/saferide_esp32.ino`, version
2.0.0, device name `SafeRide-ESP32`.

### 3.1 Firmware responsibilities

1.  Start the GPS serial interface (UART2, 9600 baud).
2.  Start the USB serial interface to the laptop (115200 baud).
3.  Initialise the OLED and, if present, the MPU-6050.
4.  Read incoming GPS characters continuously.
5.  Feed each character to the GPS parser.
6.  When a new valid fix is available, obtain latitude, longitude,
    speed, satellite count, and fix age.
7.  Detect crashes (section 3.4).
8.  Update the OLED with concise status.
9.  Emit one structured telemetry record to USB serial at a steady
    interval.
10. Report a no-fix state when valid location data is unavailable.
11. Accept commands on USB serial, including Wi-Fi and cloud settings.
12. Upload the latest telemetry and crash events to Convex when cloud
    upload is enabled.

### 3.2 Data flow

``` text
GPS NMEA stream
      |
      v
UART2 (ESP32 GPIO16 receive)
      |
      v
TinyGPSPlus parser                      MPU-6050 (optional)
      |                                        |
      +----> validity and fix age checks       |
      |                                        |
      +----> latitude / longitude              |
      |                                        |
      +----> speed / satellites                |
      |                                        v
      +----> crash detector <------------ peak g
      |            |
      +----> OLED status
      |            |
      v            v
JSON line over USB serial        telemetry mailbox / event queue
      |                                  |
      v                                  v
Laptop (optional)               core 0: Wi-Fi + HTTPS task
                                         |
                                         v
                                Convex /device/telemetry, /device/event
```

### 3.3 Serial protocol

Use newline-delimited JSON (one JSON object per line) at 115200 baud.
This is simple to parse in the browser and easy to inspect during
testing. The protocol and commands are the same as in the UNO version;
the cloud fields are new.

Example valid-fix message:

``` json
{
  "device": "SafeRide-ESP32",
  "fw": "2.0.0",
  "type": "gps",
  "fix": true,
  "lat": 8.7642,
  "lon": 78.1348,
  "speed_kmph": 0.8,
  "satellites": 7,
  "age_ms": 450
}
```

Example no-fix message:

``` json
{
  "device": "SafeRide-ESP32",
  "fw": "2.0.0",
  "type": "gps",
  "fix": false,
  "satellites": 0,
  "age_ms": 99999
}
```

Example `diag` message (new fields marked):

``` json
{
  "device": "SafeRide-ESP32",
  "fw": "2.0.0",
  "type": "diag",
  "free_ram": 214320,
  "wifi": "connected",
  "rssi": -61,
  "cloud": "ready",
  "uploads_ok": 42,
  "uploads_failed": 0,
  "last_http": 200
}
```

`free_ram` is now the free heap. The new fields are `wifi` (`off`,
`connecting`, `connected`), `rssi`, `cloud` (`off`, `ready`,
`auth_failed`, `error`), `uploads_ok`, `uploads_failed` and `last_http`
(the last HTTP status the server returned).

The coordinates above are illustrative only, not a live location.

**Commands.** Send a command as a line over USB serial.

  -----------------------------------------------------------------------
  Command                             Purpose
  ----------------------------------- -----------------------------------
  `help`, `status`, `diag`            List commands, print status, print
                                      diagnostics

  `crash`, `cancel`                   Trigger or cancel a crash alert by
                                      hand (testing)

  `sim`                               Emit simulated telemetry (marked
                                      `sim:true`)

  `selftest`                          Run the built-in self-test

  `ssid <name>`, `pass <password>`    Store Wi-Fi credentials in NVS

  `token <64 hex>`                    Store the device upload token

  `url <https://<deployment>.convex.site>`  Store the Convex HTTP base
                                      URL

  `cloud on|off`                      Enable or disable cloud upload

  `interval <10..3600>`               Telemetry upload interval in
                                      seconds (default 30)

  `config`                            Show settings; never shows the
                                      password or the token

  `forget`                            Erase the stored Wi-Fi, token and
                                      cloud settings

  `prove(<nonce>)`                    Prove the device holds its upload
                                      token (firmware 2.2.0+): replies with
                                      a `proof` line for the phone app's
                                      Bluetooth link check
  -----------------------------------------------------------------------

`scripts/provision-esp32.ps1` runs these commands for you:

``` text
pwsh scripts/provision-esp32.ps1 -Port COM5 -DeviceCode SR-DEMO-001 -Ssid "MyNetwork"
```

It issues an upload token through `admin:issueDeviceToken` and writes
the settings over USB without printing secrets.

**Protocol rules** - Send one complete JSON object followed by `\n`. -
Keep property names consistent. - Use `null` or omit unavailable numeric
values; do not present stale coordinates as a current fix. - The
consumer should reject malformed lines and ignore unrelated serial
text. - Simulated telemetry carries `sim:true`. It is never uploaded,
and the server refuses it. - Include a firmware version field.

The parser and its tests live in `scripts/protocol/`
(`serialProtocol.ts`, `telemetryValidation.ts`, `parser_test.ts`) and
are the shared contract with the frontend.

### 3.4 Crash detection

Unchanged from the UNO version. A crash is flagged when GPS speed drops
from at least 25 km/h to 5 km/h or less within 2.5 seconds. If an
MPU-6050 is present, its peak acceleration (g) is reported with the
event. The device then opens a 10-second alert/cancel window in which
the rider can cancel. No new crash is reported for 30 seconds after one
(cooldown), so one fall does not produce several events. Crash and cancel events go to USB serial and, when
cloud upload is on, to the backend.

### 3.5 Cloud uploader

Networking runs in a FreeRTOS task pinned to core 0, so GPS parsing and
crash detection on core 1 never wait on Wi-Fi or TLS.

**Telemetry: a mailbox, never a queue.** The main loop overwrites a
single "latest telemetry" slot. Every `interval` seconds (default 30,
range 10 to 3600) the network task posts whatever is in the slot to
`POST /device/telemetry`. Telemetry is never queued and never retried:
the server stamps arrival time, so replaying an old reading would
present stale data as current. A failed post is counted in
`uploads_failed` and the next interval sends fresh data. Simulated
telemetry (`sim:true`) is not uploaded.

**Events: an ordered queue.** Crash and cancel events go into a queue
and are sent to `POST /device/event` in order, so a cancel is never sent
before its crash. A failed send is retried with backoff. The uploader
gives up on an event after about 10 minutes.

**Requests.** Both endpoints live on the deployment's `.convex.site`
URL and take `Authorization: Bearer <token>` with a JSON body.

  -----------------------------------------------------------------------
  Status                              Meaning
  ----------------------------------- -----------------------------------
  200                                 Accepted

  400                                 Invalid body

  401                                 Bad or revoked token (`cloud`
                                      becomes `auth_failed`)

  403                                 Device inactive or not yet paired by
                                      its owner

  413                                 Body larger than 2 KB

  429                                 Telemetry faster than 1 per second
  -----------------------------------------------------------------------

**TLS.** All requests use HTTPS with embedded root CAs (GTS Root R1, GTS
Root R4 and GlobalSign Root CA, in `certs.h`). The firmware never uses
insecure TLS. If the deployment's certificate chain moves to a root that
is not embedded, uploads fail until `certs.h` is updated.

**Configuration in NVS.** Wi-Fi SSID and password, the upload token, the
Convex URL, the `cloud` flag and the interval are stored in the ESP32's
non-volatile storage (the `Preferences` library) and survive resets and
reflashing of the sketch. They are set with the USB commands in
section 3.3.

**Wi-Fi.** The task connects with the stored credentials and reconnects
automatically after a drop. `diag` reports `wifi` and `rssi`.

### 3.6 Suggested firmware configuration

  -----------------------------------------------------------------------
  Setting                             Value
  ----------------------------------- -----------------------------------
  GPS serial (UART2)                  9600 baud, RX GPIO16, TX GPIO17

  USB serial                          115200 baud

  I2C                                 SDA GPIO21, SCL GPIO22; OLED 0x3C,
                                      MPU-6050 0x68

  USB telemetry interval              Approximately once per second

  Cloud upload interval               30 s default, 10 to 3600 s

  Cloud upload                        Off until configured; `cloud on|off`

  GPS validity                        Require a valid fix and a recent
                                      fix age

  Output format                       One JSON object per line
  -----------------------------------------------------------------------

The GPS baud rate must match the module's configured rate.

------------------------------------------------------------------------

## 4. Dashboard (separate frontend repository)

The web dashboard (Vite/React, Web Serial, Leaflet map) was removed from
this repository, along with `index.html`, `gps.html` and the GitHub
Pages workflow. It lives in a separate frontend repository that will be
merged with this one later. This repository does not host or build any
UI.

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
    `events.report`. This path still exists and is now secondary to the
    device's own upload.

**Browser requirement:** Web Serial needs a compatible Chromium-based
desktop browser (commonly Chrome or Edge) and a secure context (HTTPS, or
localhost in development). It is needed only for the browser forwarding
path. The direct ESP32 upload needs no browser at all.

Function contracts are in `convex/README.md`. UI behaviour (map, status
panels, preview mode) is documented and tested in the frontend
repository.

------------------------------------------------------------------------

## 5. Repository structure

``` text
saferide/
├── convex/                 backend: schema, functions, http.ts, crons, tests
├── firmware/
│   └── saferide_esp32/
│       ├── saferide_esp32.ino
│       ├── certs.h         embedded root CAs
│       └── README.md
├── scripts/
│   ├── provision-esp32.ps1 issue a token and write config over USB
│   ├── protocol/           serialProtocol.ts, telemetryValidation.ts, parser_test.ts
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

The scripts folder also holds the device test, serial capture and
account setup helpers. The old Arduino UNO sketch was removed; git history
keeps it.

### 5.1 Backend (Convex + Clerk)

The backend is Convex (database and functions, in `convex/` at the
repository root) with Clerk for sign-in. Run it with `npx convex dev`;
test it with `npm test` and `npm run typecheck`. It is the destination of
the ESP32's direct upload and of the dashboard's live queries.

**Device HTTP path.** `convex/http.ts` exposes two endpoints on the
deployment's `.convex.site` URL:

-   `POST /device/telemetry` --- the latest reading.
-   `POST /device/event` --- crash and cancel events.

Both require `Authorization: Bearer <token>` and return the statuses
listed in section 3.5. They run the same ingest and report code as the
dashboard's `telemetry.ingest` and `events.report` mutations, so history
opt-in, retention, validation and privacy rules are identical on both
paths.

**Upload tokens.** A token is 32 random bytes, hex encoded. Only its
SHA-256 hash is stored. Each device has one live token. A token is
issued by `admin:issueDeviceToken` or by the owner's
`devices.issueUploadToken`. It is revoked by reissuing, by
`admin:revokeDeviceTokens`, by `devices.revokeUploadTokens`, or by
`admin:releaseDevice`.

**Pairing.** The device must still be paired by its owner with a claim
code before uploads are accepted; until then the endpoints answer 403.

Everything else is opt-in and unchanged:

-   **Latest state only by default.** One row per device holds the most
    recent reading. No location history is kept.
-   **Opt-in history.** The owner can turn history on and pick a
    retention of 1 to 90 days. Old readings are deleted on each write
    and by a daily job.
-   **Crash events.** Crash events and their cancellation are stored for
    the device's owner only. Simulated crashes are stored as tests.
-   **Pairing codes.** An admin issues a 32-character, single-use code.
    Only its SHA-256 hash is stored. A user gets 5 failed attempts per
    15 minutes.
-   **Access.** Every query and mutation checks that the caller owns the
    device. Nothing is public.

**Free plan usage.** At the 30-second default, one device makes about
2,880 uploads a day, roughly 86,000 a month (at most about 175,000
function calls counting each upload's action and mutation), against
Convex's free allowance of 1,000,000 a month. The 10-second minimum
triples that.

See `convex/README.md` for setup and function contracts.

**CI and deploy.** `.github/workflows/test.yml` runs on pull requests:
typecheck and `npm test` on Node 24. `npm test` covers the Convex tests
and the protocol and migration tests.
`.github/workflows/deploy.yml` also uses Node 24, runs on pushes to `main` and executes
`npx convex deploy` using the `CONVEX_DEPLOY_KEY` secret.

### 5.2 Crash alerts

When a real crash (source `gps_decel` or `impact`) is stored, Convex
schedules an alert for 15 s later: the rider's 10 s cancel window on the
device plus 5 s for the cancel to arrive over Wi-Fi:

```
crash event stored -> wait 15 s -> still not cancelled?
    yes -> email (Resend, from saferide.grk2012.me) + Telegram bot message
           to every active emergency contact: time, Google Maps link, speeds, impact
    no  -> nothing is sent
cancel arrives after the alert went out -> "alert cancelled" follow-up
```

-   **Contacts.** Up to 5 per device, added by the owner. They opt in
    first: by confirming an email link, or by opening the bot's
    `t.me/...?start=<code>` link. Codes are single use and expire after
    48 hours.
-   **Location.** The crash report's position, or the last known
    position when the crash had no fix and that position is under
    30 minutes old.
-   **Tests.** Simulated crashes never alert anyone. `alerts.sendTest`
    sends a clearly marked test message, at most once a minute.
-   **Logs.** Every message attempt is recorded in `alertDeliveries`,
    with the error if it failed, and kept for 90 days.

See `convex/README.md`, "Crash alerts", for the setup steps.

------------------------------------------------------------------------

## 6. Safety, privacy, and reliability

SafeRide is a prototype and must not be represented as a certified
vehicle safety or emergency-response system.

-   Do not use the dashboard while riding. A passenger or stationary
    operator should handle it.
-   GPS can be inaccurate, delayed, or unavailable indoors and in
    obstructed areas.
-   Display the age of the latest fix so users can recognise stale data.
-   Never treat a missing GPS fix as a confirmed stationary location.
-   Do not claim that the device can be tracked remotely when nothing
    connects it to the internet. Today that is a Wi-Fi network, a phone
    hotspot or a laptop forwarding USB; once the mobile app exists, the
    paired phone as well.
-   Do not expose a public dashboard containing a rider's live location.
-   Obtain consent before collecting or sharing anyone's location.
-   A crash alert goes out only if the crash event reaches Convex: over
    the device's own Wi-Fi today, and through the paired phone once the
    mobile app exists. Delivery then depends on email and Telegram, so it
    is not guaranteed. Contacts are told to call the rider and, if they
    cannot reach them, emergency services.
-   Keep demonstration/sample coordinates visibly labelled as simulated.
    Simulated telemetry is not uploaded.
-   Do not make emergency-response promises without a tested, supported
    communications service. A crash event that cannot be delivered
    within about 10 minutes is dropped.

**Secrets.**

-   The upload token is shown once, when it is issued. The server stores
    only its SHA-256 hash. The provisioning script and the firmware
    never print the token or the Wi-Fi password, and `config` omits
    both.
-   The device stores the Wi-Fi password and token in NVS. Anyone with
    physical access and a USB cable can run `forget` or reconfigure the
    device, but cannot read the secrets back through the firmware
    commands. NVS is not encrypted in this version, so someone who can
    dump the flash could still recover them (see section 8).
-   If a device is lost, revoke its token (`devices.revokeUploadTokens`
    or `admin:revokeDeviceTokens`). Uploads then fail with 401 and `cloud`
    shows `auth_failed`.
-   TLS uses embedded root CAs and always verifies the server.

------------------------------------------------------------------------

## 7. End-to-end test plan

The full checklist is in `docs/TEST_PLAN.md`. In outline:

### Stage 1 --- Hardware checks

-   Inspect the GPS, OLED and MPU-6050 board voltage markings.
-   Confirm common ground.
-   Confirm GPS TX reaches ESP32 GPIO16.
-   Confirm OLED (and MPU-6050) SDA/SCL reach GPIO21/GPIO22.
-   Connect the ESP32 to the laptop with a data-capable USB cable.

### Stage 2 --- Firmware checks

-   Select the board **ESP32 Dev Module** (`esp32:esp32:esp32`) and the
    serial port in the Arduino IDE.
-   Install `TinyGPSPlus` and `SSD1306Ascii`.
-   Upload the firmware.
-   Open Serial Monitor at 115200 baud.
-   Confirm newline-delimited JSON appears, with `fw` 2.0.0.
-   Test outdoors or near a clear view of the sky for a GPS fix.

### Stage 3 --- Wi-Fi and cloud checks

-   Provision Wi-Fi and a token with `scripts/provision-esp32.ps1`.
-   Confirm `config` shows no password or token.
-   Confirm an upload before pairing is refused (`last_http` 403).
-   After pairing, confirm the device status updates about every 30 s.
-   Confirm a crash and its cancel appear in order in `emergencyEvents`.
-   Drop and restore Wi-Fi and confirm recovery.
-   Revoke the token and confirm 401 and `auth_failed`.

### Stage 4 --- Backend checks

-   Run `npm test` (includes the protocol and migration tests) and
    `npm run typecheck` from the repository root.
-   Check pairing, history opt-in and retention behaviour.

### Stage 5 --- Recovery checks

-   Test GPS signal unavailable.
-   Test malformed serial input.
-   Test unplugging and replugging the cable.
-   Test power cycling with Wi-Fi in range (settings persist in NVS).

UI checks (map, status panels, browser serial) belong to the frontend
repository.

------------------------------------------------------------------------

## 8. Known limitations and future upgrades

### Current version

-   ESP32 + NEO-6M + OLED, optional MPU-6050.
-   Direct HTTPS upload to Convex over Wi-Fi, plus USB serial.
-   No cellular connection. Uploads need a Wi-Fi network or phone
    hotspot.
-   No store-and-forward of telemetry; crash events are retried for
    about 10 minutes only.
-   Provisioning needs a USB connection.
-   Wi-Fi password and token are stored in NVS without flash or NVS
    encryption.
-   No over-the-air firmware updates.
-   No guaranteed emergency alert delivery.

### Possible future versions

-   A cellular modem (SIM7600-class) so rides without Wi-Fi still
    upload.
-   Provisioning without USB, through BLE or a captive portal.
-   Over-the-air (OTA) firmware updates.
-   NVS and flash encryption to protect the Wi-Fi password and token.
-   A plan for rotating the embedded root CAs in `certs.h`.

Each would add hardware, power design, security work and end-to-end
testing. See `docs/FUTURE_CHANGES.md`.

------------------------------------------------------------------------

## 9. Final architecture summary

**The primary SafeRide data path is:**

`NEO-6M GPS (+ MPU-6050) → ESP32 → Wi-Fi, HTTPS → Convex /device/telemetry and /device/event → latest state per device and crash events (GPS history only if the owner turns it on) → live queries → Dashboard (frontend repository)`

**Local and secondary paths:**

`ESP32 → USB serial (JSON lines) → Laptop → Browser Web Serial API → Dashboard → Convex (telemetry.ingest, events.report)`

The ESP32 is responsible for reading GPS data, detecting crashes,
formatting telemetry and, when configured, uploading it. Convex stores
only what the owner has opted into. The dashboard must clearly indicate
whether it is showing a real device, a valid GPS fix, or preview data.
