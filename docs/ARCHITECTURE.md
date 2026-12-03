# SafeRide — System Architecture

## Overview

`NEO-6M GPS → Arduino UNO → USB Type-B/Type-C data cable → Laptop → Web Serial API → SafeRide dashboard → Map and telemetry`

The Arduino reads GPS data, updates the OLED, and transmits newline-delimited JSON over USB serial. The laptop browser reads that stream using Web Serial and updates the dashboard.

## Hardware

| Part | Role |
|---|---|
| Arduino UNO | GPS parsing, OLED updates, telemetry output |
| NEO-6M GPS | Satellite-derived position and speed |
| I2C OLED | Local status display |
| USB Type-B to Type-C data cable | Power, programming, and serial data |
| Laptop | Runs desktop Chrome/Edge and hosts the USB serial bridge |

### Pin plan

| Signal | UNO pin |
|---|---|
| GPS TX | D2 (SoftwareSerial receive) |
| GPS GND | GND |
| OLED SDA | A4 |
| OLED SCL | A5 |
| OLED GND | GND |

GPS RX is not required for one-way reading. Check exact module supply requirements and OLED controller/address before powering/configuring. The firmware assumes an SSD1306 128x64 OLED at I2C 0x3C.

## Firmware

- SoftwareSerial receives GPS bytes on D2 at 9600 baud.
- TinyGPSPlus parses the NMEA stream.
- Wire and Adafruit SSD1306 drive the OLED.
- USB serial outputs one JSON object per line at 115200 baud.
- Telemetry includes device, firmware, fix, latitude, longitude, speed_kmph, satellites, and age_ms.
- A fix is treated as recent only when its age is under 10 seconds.

## Website

`index.html` is a self-contained static dashboard:
- Connect/Disconnect controls using Web Serial.
- Newline-delimited JSON parser and validation.
- GPS fix state, coordinate, speed, satellite count, fix age.
- Leaflet map with OpenStreetMap tiles.
- Connection activity log.
- No cloud backend and no persistent location storage.

Serve from HTTPS or localhost and use desktop Chrome/Edge. Web Serial is not available in all browsers, particularly many mobile browsers.

## Deployment

Publish the repository root using GitHub Pages: repository Settings → Pages → Deploy from a branch → main → root. Once published, open the HTTPS site on the laptop, connect the UNO with a data-capable USB cable, click Connect Arduino, and select the serial port.

## Limitations

The Arduino UNO has no built-in Wi-Fi or cellular radio. The laptop is required as a bridge. This version cannot remotely track the device when the laptop is disconnected. GPS reception may be weak indoors or obstructed. The prototype is not a certified vehicle safety or emergency-response system. Do not use the dashboard while riding.
