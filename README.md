# SafeRide

A laptop-connected GPS monitoring prototype using Arduino UNO, NEO-6M GPS, and an OLED display.

## Project pages and source

- `index.html` — existing SafeRide project homepage (preserved).
- `gps.html` — live GPS dashboard using browser Web Serial.
- `firmware/saferide_uno.ino` — Arduino UNO firmware for GPS parsing, OLED status, and JSON serial telemetry.
- `docs/ARCHITECTURE.md` — system architecture and operating limitations.
- `.github/workflows/pages.yml` — GitHub Pages deployment workflow.

## Hardware baseline

- Arduino UNO
- NEO-6M GPS breakout
- I2C SSD1306 OLED (firmware assumes 128x64 at address 0x3C; verify the actual display)
- USB Type-B to Type-C **data** cable
- Laptop with desktop Chrome or Edge

GPS TX connects to UNO D2; GPS GND to UNO GND. OLED SDA/SCL connect to A4/A5. Confirm the voltage requirements printed on the exact modules before powering them.

## Arduino setup

Install these Arduino IDE libraries:
- TinyGPSPlus
- Adafruit GFX Library
- Adafruit SSD1306

Open `firmware/saferide_uno.ino`, select the correct UNO board and port, then upload. GPS input is configured for 9600 baud; USB telemetry is 115200 baud. The dashboard expects 115200 baud.

## Publish with GitHub Pages

The included Actions workflow deploys the repository root on pushes to `main`. In the repository, open **Settings → Pages** and select **GitHub Actions** as the build/deployment source if it is not already selected. After the workflow succeeds, open the published site and append `gps.html` to the site URL to open the live GPS console.

The dashboard requires a secure HTTPS page (or localhost) and a compatible desktop Chromium browser. Click **Connect Arduino** and select the UNO serial port.

## Limitations and safety

The UNO has no built-in Wi-Fi or cellular connection. The laptop is the bridge between the Arduino and website; live tracking stops when the laptop or serial connection is disconnected. GPS can be delayed or unavailable indoors. The prototype is not a certified vehicle safety or emergency-response system. Do not operate the dashboard while riding.

Location data is processed in the browser and is not sent to a cloud backend by this project.
