# SafeRide --- Complete System Architecture

**Project:** SafeRide\
**Version:** 1.0\
**Date:** 3 December 2026\
**Hardware baseline:** Arduino UNO + NEO-6M GPS module + OLED display\
**Connection:** USB Type-B (Arduino) to USB Type-C (laptop) data cable\
**Deployment target:** Standalone web application built with AppDeploy

------------------------------------------------------------------------

## 1. System overview

SafeRide is a laptop-connected GPS monitoring prototype. The Arduino
reads location data from the NEO-6M GPS receiver, displays a compact
status on the OLED, and sends structured telemetry to a browser over USB
serial. The SafeRide web dashboard reads that serial stream using the
browser's Web Serial API.

``` text
                    SATELLITES
                        |
                        v
                 +-------------+
                 | NEO-6M GPS  |
                 +-------------+
                        |
                 UART serial data
                        |
                        v
+----------------+  USB serial   +------------------+
|  OLED display  |<------------->|   ARDUINO UNO    |
|  local status  |   I2C         | GPS parsing and  |
+----------------+               | telemetry output |
                                 +------------------+
                                         |
                                USB Type-B to Type-C
                                         |
                                         v
                                +------------------+
                                |      LAPTOP      |
                                | Chrome / Edge    |
                                +------------------+
                                         |
                                  Web Serial API
                                         |
                                         v
                                +------------------+
                                | SafeRide website |
                                | Live dashboard   |
                                +------------------+
                                  |       |      |
                                  v       v      v
                                Map    Status  Telemetry
```

### Important operating limitation

The Arduino UNO does not have built-in Wi-Fi or cellular connectivity.
In this version, the laptop is the bridge between the Arduino and the
website. Live tracking therefore works only while the Arduino is
connected to a compatible laptop, the dashboard is open, and the browser
serial connection is active.

This design does **not** provide independent remote tracking when the
laptop is disconnected. That would require additional communication
hardware and a suitable network service.

------------------------------------------------------------------------

## 2. Hardware architecture

### 2.1 Main components

  -----------------------------------------------------------------------
  Component                           Role
  ----------------------------------- -----------------------------------
  Arduino UNO                         Reads GPS data, processes it,
                                      updates the OLED, and sends
                                      telemetry

  NEO-6M GPS module                   Receives satellite navigation data
                                      and provides location/time
                                      information

  OLED display                        Shows local GPS and device status

  Mini breadboard                     Holds connections where required

  USB Type-B to Type-C data cable     Powers/programs the UNO and carries
                                      serial data to the laptop

  Laptop                              Runs the browser dashboard and acts
                                      as the data bridge
  -----------------------------------------------------------------------

### 2.2 Connection plan

The following is the intended logical pin mapping. Check the labels on
the exact breakout boards before applying power; NEO-6M carrier boards
and OLED modules can differ.

  -----------------------------------------------------------------------
  Module pin              Arduino UNO pin         Purpose
  ----------------------- ----------------------- -----------------------
  GPS TX                  D2                      GPS data into Arduino
                                                  SoftwareSerial receive
                                                  pin

  GPS GND                 GND                     Common ground

  GPS VCC                 Appropriate supply pin  Power
                          specified on the GPS    
                          carrier board           

  OLED SDA                A4                      I2C data

  OLED SCL                A5                      I2C clock

  OLED GND                GND                     Common ground

  OLED VCC                Supply specified on the Power
                          OLED board              
  -----------------------------------------------------------------------

**Notes** - GPS TX → Arduino D2 is the receive path used by the
Arduino. - GPS RX is not required for basic one-way GPS reading and can
remain disconnected. - Do not guess the GPS or OLED supply voltage.
Follow the voltage markings and documentation for the exact modules. -
The Arduino, GPS module, and OLED must share a common ground. - This
baseline does not require an ESP32. - The laptop cable must support
data, not charging only.

### 2.3 Libraries

The Arduino firmware is expected to use: - `NeoSWSerial` --- GPS on D2
(used instead of `SoftwareSerial`). - `TinyGPSPlus` --- parses NMEA GPS
sentences. - `Wire` --- I2C communication. - `SSD1306Ascii` for the OLED.

The OLED controller and dimensions must be confirmed from the actual
display module before finalising its library configuration.

------------------------------------------------------------------------

## 3. Firmware architecture

### 3.1 Firmware responsibilities

1.  Start the GPS serial interface.
2.  Start the USB serial interface to the laptop.
3.  Initialise the OLED.
4.  Read incoming GPS characters continuously.
5.  Feed each character to the GPS parser.
6.  When a new valid fix is available, obtain latitude, longitude,
    speed, satellite count, and fix age.
7.  Update the OLED with concise status.
8.  Emit one structured telemetry record to USB serial at a steady
    interval.
9.  Report a no-fix state when valid location data is unavailable.

### 3.2 Data flow

``` text
GPS NMEA stream
      |
      v
SoftwareSerial (Arduino D2 receive)
      |
      v
TinyGPSPlus parser
      |
      +----> validity and fix age checks
      |
      +----> latitude / longitude
      |
      +----> speed / satellites
      |
      +----> OLED status
      |
      v
JSON line over USB serial
      |
      v
Laptop browser
```

### 3.3 Serial protocol

Use newline-delimited JSON (one JSON object per line). This is simple to
parse in the browser and easy to inspect during testing.

Example valid-fix message:

``` json
{
  "device": "SafeRide-UNO",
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
  "device": "SafeRide-UNO",
  "type": "gps",
  "fix": false,
  "satellites": 0,
  "age_ms": 99999
}
```

The coordinates above are illustrative only, not a live location.

**Protocol rules** - Send one complete JSON object followed by `\n`. -
Keep property names consistent. - Use `null` or omit unavailable numeric
values; do not present stale coordinates as a current fix. - The browser
should reject malformed lines and ignore unrelated serial text. -
Include a firmware version field when the firmware is versioned.

### 3.4 Suggested firmware configuration

  -----------------------------------------------------------------------
  Setting                             Suggested starting value
  ----------------------------------- -----------------------------------
  GPS software serial                 9600 baud, unless the module is
                                      configured differently

  USB serial                          9600 or 115200 baud; use the same
                                      value in the dashboard

  Telemetry interval                  Approximately once per second

  GPS validity                        Require a valid fix and a recent
                                      fix age

  Output format                       One JSON object per line
  -----------------------------------------------------------------------

The actual baud rate must match the GPS module's configured baud rate
and the browser's serial connection settings.

------------------------------------------------------------------------

## 4. Website architecture

### 4.1 Main dashboard

The SafeRide dashboard should contain:

-   **Connection panel:** Connect / Disconnect controls and selected
    serial-port state.
-   **GPS status:** Searching, Fix acquired, or Signal lost.
-   **Live map:** Map marker updated only when a valid, recent GPS fix
    arrives.
-   **Coordinates:** Latitude and longitude.
-   **Movement data:** Speed in km/h.
-   **Satellite information:** Satellite count and fix age.
-   **Device information:** SafeRide device name and firmware version,
    when supplied.
-   **Event/status log:** Recent connection and GPS status events.
-   **Preview mode:** Clearly labelled simulated data for interface
    demonstrations only.

### 4.2 Frontend modules

  -----------------------------------------------------------------------
  Module                              Responsibility
  ----------------------------------- -----------------------------------
  `App`                               Main application shell and page
                                      layout

  `SerialConnection`                  Requests and manages browser
                                      serial-port access

  `TelemetryParser`                   Converts newline-delimited JSON
                                      into typed telemetry

  `TelemetryStore`                    Holds the latest valid device state

  `GpsStatus`                         Displays fix and connection status

  `LiveMap`                           Displays the latest valid
                                      coordinate

  `DevicePanel`                       Displays speed, satellites, and
                                      device information

  `EventLog`                          Shows recent system events

  `PreviewMode`                       Supplies clearly marked sample data
                                      without claiming it is live
  -----------------------------------------------------------------------

### 4.3 Browser serial workflow

1.  User opens the SafeRide website in a supported desktop browser.
2.  User clicks **Connect Arduino**.
3.  The website calls `navigator.serial.requestPort()` from that click.
4.  The user selects the Arduino serial port in the browser prompt.
5.  The website opens the port at the configured baud rate.
6.  A stream reader receives bytes from the port.
7.  The frontend buffers bytes until a newline is received.
8.  Each complete line is parsed as JSON.
9.  Valid telemetry updates the dashboard.
10. Disconnect closes the reader and serial port cleanly.

**Browser requirement:** Web Serial is supported in compatible
Chromium-based desktop browsers, commonly Chrome and Edge. It requires a
secure context such as HTTPS (or localhost during development). Mobile
browsers may not provide the required Web Serial support, so the primary
demonstration target is a laptop.

### 4.4 Map behaviour

The map should: - Start in a neutral state until a valid GPS fix
arrives. - Move the marker when a new valid coordinate is received. -
Show the latest coordinate and last-update age. - Avoid drawing a route
unless a sequence of valid fixes is available. - Clearly distinguish a
live device fix from preview/demo data.

An OpenStreetMap-based map library or an embedded map view can be used.
Any map tile provider's usage terms and attribution requirements must be
followed.

------------------------------------------------------------------------

## 5. AppDeploy application structure

The standalone AppDeploy project should be organised into these logical
areas:

``` text
saferide/
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── ConnectionPanel
│   │   │   ├── GpsStatus
│   │   │   ├── LiveMap
│   │   │   ├── TelemetryCards
│   │   │   └── EventLog
│   │   ├── hooks/
│   │   │   └── useSerialConnection
│   │   ├── lib/
│   │   │   ├── serialProtocol
│   │   │   └── telemetryValidation
│   │   ├── App
│   │   └── main
│   └── public/
├── firmware/
│   └── saferide_uno/
│       └── saferide_uno.ino
├── docs/
│   ├── ARCHITECTURE.md
│   └── TEST_PLAN.md
└── README.md
```

This is a proposed source layout. The exact file structure may differ
depending on the AppDeploy starter template.

### 5.1 Backend (optional: Convex + Clerk)

A backend is **not required** for live GPS display. The browser reads
the USB serial connection directly, and the dashboard works with no
account.

An optional backend adds accounts, device pairing and a "My device"
view that updates live. It is Convex (database and functions, in
`frontend/convex/`) with Clerk for sign-in. Everything in it is opt-in:

-   **Forwarding.** After signing in and pairing a device, the browser
    can forward each GPS line to Convex. The default interval is every
    5 seconds. Local display stays at 1 Hz.
-   **Crash reporting.** Crash events (and their cancellation) are sent
    only if the rider turns reporting on.
-   **Latest state only by default.** One row per device holds the most
    recent reading. No location history is kept.
-   **Opt-in history.** The owner can turn history on and pick a
    retention of 1 to 90 days. Old readings are deleted on each write
    and by a daily job.
-   **Pairing codes.** An admin issues a 32-character, single-use code.
    Only its SHA-256 hash is stored. A user gets 5 failed attempts per
    15 minutes.
-   **Access.** Every query and mutation checks that the caller owns the
    device. Nothing is public.

See `frontend/convex/README.md` for setup and function contracts.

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
-   Do not claim that the website can track the device remotely when the
    laptop is disconnected.
-   Do not expose a public dashboard containing a rider's live location.
-   Obtain consent before collecting or sharing anyone's location.
-   Keep demonstration/sample coordinates visibly labelled as simulated.
-   Do not make emergency-response promises without a tested, supported
    communications service.

------------------------------------------------------------------------

## 7. End-to-end test plan

### Stage 1 --- Hardware checks

-   Inspect the GPS and OLED board voltage markings.
-   Confirm common ground.
-   Confirm GPS TX reaches Arduino D2.
-   Confirm OLED SDA/SCL use the correct UNO I2C pins.
-   Connect the UNO to the laptop with a data-capable Type-B-to-Type-C
    cable.

### Stage 2 --- Firmware checks

-   Select the correct Arduino UNO board and serial port in the Arduino
    IDE.
-   Install the required libraries.
-   Upload the firmware.
-   Open Serial Monitor at the firmware's USB baud rate.
-   Confirm newline-delimited JSON appears.
-   Test outdoors or near a clear view of the sky for a GPS fix.

### Stage 3 --- Browser checks

-   Open the deployed SafeRide site in a compatible desktop browser.
-   Click Connect Arduino and select the correct port.
-   Confirm the connection status changes.
-   Confirm valid telemetry updates the dashboard.
-   Disconnect the cable and confirm the dashboard reports disconnection
    rather than continuing to show stale data as live.

### Stage 4 --- Map checks

-   Confirm the map marker appears only after a valid fix.
-   Confirm the marker updates when coordinates change.
-   Confirm invalid or stale fixes do not overwrite a newer valid
    location.
-   Confirm preview mode is visibly labelled as simulated.

### Stage 5 --- Recovery checks

-   Refresh the page and reconnect.
-   Test GPS signal unavailable.
-   Test malformed serial input.
-   Test serial port already in use.
-   Test unplugging the cable during operation.
-   Confirm the dashboard can recover without requiring a full
    application rebuild.

------------------------------------------------------------------------

## 8. Known limitations and future upgrades

### Current version

-   Arduino UNO + NEO-6M + OLED.
-   USB serial connection to laptop.
-   Browser-based live dashboard.
-   No ESP32.
-   No independent cellular or Wi-Fi connection.
-   No remote tracking when the laptop is disconnected. Optional
    forwarding to the backend works only while the laptop is connected.
-   No guaranteed emergency alert delivery.

### Possible future version

A future revision could add a dedicated communications module so the
device no longer depends on a laptop. (An optional backend already
exists for forwarding from the laptop, see section 5.1.) That would change the device architecture and require
additional hardware, power design, network coverage, authentication, and
end-to-end testing. It is not part of the current USB-connected build.

------------------------------------------------------------------------

## 9. Final architecture summary

**The current SafeRide data path is:**

`NEO-6M GPS → Arduino UNO → USB Type-B/Type-C cable → Laptop → Browser Web Serial API → SafeRide Dashboard → Map and telemetry display`

**Optional, opt-in path:**

`Dashboard → Convex (telemetry.ingest, every 5 s by default) → latest state per device (and GPS history only if the owner turns it on)`

The Arduino is responsible for reading and formatting GPS data. The
laptop provides the connection to the website. The website displays the
data and must clearly indicate whether it is connected to a real device,
receiving a valid GPS fix, or showing preview data.
