# SafeRide UNO firmware 1.0.0

Arduino UNO + NEO-6M GPS + I2C OLED. Prints one JSON line per second on USB
serial (115200 baud) and shows status on the OLED. Prototype, not a certified
safety device.

## Wiring

| Part | Pin | UNO |
|------|-----|-----|
| NEO-6M | TX | D2 (SoftwareSerial RX) |
| NEO-6M | RX | not connected (D3 reserved) |
| NEO-6M / OLED | GND | GND (common ground) |
| NEO-6M / OLED | VCC | check the voltage marking on each module; do not guess |
| OLED | SDA / SCL | A4 / A5 |

Use a data-capable USB cable.

## Libraries (Library Manager)

- `TinyGPSPlus` (Mikal Hart)
- `SSD1306Ascii` (Bill Greiman)

OLED settings (address 0x3C/0x3D, 128x64/128x32, SSD1306 vs SH1106) are the
commented `#define`s at the top of `saferide_uno.ino`. If the OLED is missing the
firmware keeps running over serial.

## Upload

1. Open `saferide_uno.ino` in Arduino IDE (folder name must stay `saferide_uno`).
2. Board: Arduino Uno, select the COM port, click Upload.
3. Tools > Serial Monitor, baud **115200**. You should see a `boot` line, then a
   `gps` line every second (`fix:false` until the GPS locks, usually outdoors).

## Serial protocol

One JSON object per line, terminated by `\n`:

```
{"device":"SafeRide-UNO","fw":"1.0.0","type":"status","status":"boot"}
{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":true,"lat":8.764200,"lon":78.134800,"speed_kmph":0.8,"satellites":7,"hdop":1.2,"age_ms":450}
{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":false,"satellites":0,"hdop":null,"age_ms":null}
{"device":"SafeRide-UNO","fw":"1.0.0","type":"status","status":"no_gps_data"}
```

- `fix` is true only if the location is valid and at most 2000 ms old.
- When `fix` is false, `lat`, `lon` and `speed_kmph` are omitted.
- `satellites`, `hdop`, `age_ms` are `null` when unavailable (`age_ms` with
  `fix:false` is the location age if one was ever valid, else `null`).
- `no_gps_data` is sent (at most every 5 s, in place of `gps` lines) when no
  bytes at all arrive from the GPS for over 5 s: check wiring.
