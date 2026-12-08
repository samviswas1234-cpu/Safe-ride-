# Archived firmware

## `saferide_esp32_devkit/`: ESP32 DevKit firmware 2.3.0 (not the current hardware)

**Do not flash this onto the AI-Thinker ESP32-CAM.** It targets a generic ESP32 DevKit. Its pins
clash with the ESP32-CAM: GPIO16 is the CAM's PSRAM chip select, and GPIO21/22 are camera data
and clock lines.

The current hardware is an Arduino UNO (`firmware/saferide_uno/`) plus an AI-Thinker
ESP32-CAM. This folder is kept as reference: its Wi-Fi uploader (`cloud.cpp`, `cloud.h`), TLS
roots (`certs.h`) and Bluetooth link (`ble.cpp`, `ble.h`) are the starting point for the
ESP32-CAM firmware.
