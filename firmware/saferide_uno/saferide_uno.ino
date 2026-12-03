/*
  SafeRide UNO firmware 1.0.0
  Arduino UNO + NEO-6M GPS + I2C OLED. Reads GPS NMEA, prints one JSON line per
  second on USB serial (115200 baud) and shows a short status on the OLED.

  PROTOTYPE - NOT A CERTIFIED SAFETY DEVICE.

  Wiring
    NEO-6M TX  -> UNO D2   (SoftwareSerial RX)
    NEO-6M RX  -> not connected (D3 is reserved as the unused SoftwareSerial TX)
    NEO-6M GND -> UNO GND
    NEO-6M VCC -> see the voltage note below
    OLED SDA   -> UNO A4
    OLED SCL   -> UNO A5
    OLED GND   -> UNO GND
    OLED VCC   -> see the voltage note below
    All modules must share a common ground with the UNO.

  Check the voltage marking printed on YOUR GPS and OLED modules (3.3 V only,
  5 V tolerant, or either via an on-board regulator) before powering them.
  Do not guess VCC. Use a data-capable USB cable (charge-only cables will not
  show a serial port).

  Libraries (Arduino IDE Library Manager, or arduino-cli lib install)
    "TinyGPSPlus"  (Mikal Hart)
    "SSD1306Ascii" (Bill Greiman) - small RAM footprint; Adafruit_SSD1306 is not
                                    used because its 1 KB framebuffer is too big
                                    for the UNO's 2 KB RAM.
    SoftwareSerial and Wire ship with the AVR core.

  Serial protocol: see README.md in this folder (newline-delimited JSON).
*/

#include <Wire.h>
#include <SoftwareSerial.h>
#include <TinyGPSPlus.h>
#include "SSD1306AsciiWire.h"

// ---------------------------------------------------------------- config ---
#define FW_VERSION      "1.0.0"
#define DEVICE_NAME     "SafeRide-UNO"

#define GPS_RX_PIN      2        // UNO receives from GPS TX
#define GPS_TX_PIN      3        // unused (GPS RX not wired)
#define GPS_BAUD        9600
#define USB_BAUD        115200

// --- OLED configuration (confirm against the real module) ---
// I2C address: 0x3C is the common one; some modules use 0x3D.
#define OLED_I2C_ADDRESS 0x3C
// Panel size: Adafruit128x64 for 128x64 modules; use Adafruit128x32 for 128x32.
#define OLED_PANEL       Adafruit128x64
// Controller: most 0.96" modules are SSD1306 (use as-is). Many 1.3" modules are
// SH1106 -> change OLED_PANEL to SH1106_128x64. The controller CANNOT be
// detected in software; confirm it from the actual module (a shifted image or
// 2-pixel garbage column on the left/right means SH1106).

#define REPORT_INTERVAL_MS   1000UL
#define FIX_MAX_AGE_MS       2000UL
#define NO_DATA_TIMEOUT_MS   5000UL
// ---------------------------------------------------------------------------

SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;
SSD1306AsciiWire oled;

bool oledOk = false;
unsigned long lastCharMs = 0;      // millis() of last GPS byte (0 = none yet)
bool anyChars = false;
unsigned long lastReportMs = 0;
unsigned long lastNoDataMs = 0;

// OLED line cache: 6 text lines of up to 21 chars (+NUL)
#define OLED_LINES 6
#define OLED_COLS  21
char oledShown[OLED_LINES][OLED_COLS + 1];

// Read everything waiting from the GPS (keeps the 64-byte buffer from filling).
static void feedGps() {
  while (gpsSerial.available() > 0) {
    gps.encode(gpsSerial.read());
    lastCharMs = millis();
    anyChars = true;
  }
}

static void printHeader(const __FlashStringHelper *type) {
  Serial.print(F("{\"device\":\"" DEVICE_NAME "\",\"fw\":\"" FW_VERSION "\",\"type\":\""));
  Serial.print(type);
  Serial.print('"');
}

static void printStatus(const __FlashStringHelper *status) {
  printHeader(F("status"));
  Serial.print(F(",\"status\":\""));
  Serial.print(status);
  Serial.println(F("\"}"));
}

// Draw one line only if its text changed.
static void oledLine(uint8_t row, const char *text) {
  if (!oledOk || row >= OLED_LINES) return;
  if (strncmp(oledShown[row], text, OLED_COLS) == 0) return;
  strncpy(oledShown[row], text, OLED_COLS);
  oledShown[row][OLED_COLS] = '\0';
  oled.setCursor(0, row);
  oled.print(text);
  oled.clearToEOL();
}

static void oledInit() {
  Wire.begin();
  Wire.setClock(400000L);
  Wire.beginTransmission(OLED_I2C_ADDRESS);
  if (Wire.endTransmission() != 0) {
    oledOk = false;        // not found: keep running over serial only
    return;
  }
  oled.begin(&OLED_PANEL, OLED_I2C_ADDRESS);
  oled.setFont(Adafruit5x7);
  oled.clear();
  for (uint8_t i = 0; i < OLED_LINES; i++) oledShown[i][0] = '\x01';  // force first draw
  oledOk = true;
}

static void updateOled(bool fix, bool noData) {
  char buf[OLED_COLS + 1];
  char num[12];

  oledLine(0, "SafeRide " FW_VERSION);
  oledLine(1, noData ? "GPS: NO DATA" : (fix ? "GPS: FIX" : "GPS: SEARCHING"));
  feedGps();

  // Line 3: satellites / HDOP
  char sats[6], hd[8];
  if (gps.satellites.isValid()) { itoa((int)gps.satellites.value(), sats, 10); }
  else { strcpy(sats, "--"); }
  if (gps.hdop.isValid()) { dtostrf(gps.hdop.hdop(), 1, 1, hd); }
  else { strcpy(hd, "--"); }
  snprintf(buf, sizeof(buf), "Sats:%s HDOP:%s", sats, hd);
  oledLine(2, buf);
  feedGps();

  if (fix) {
    dtostrf(gps.location.lat(), 1, 5, num);
    snprintf(buf, sizeof(buf), "Lat: %s", num);
    oledLine(3, buf);
    feedGps();
    dtostrf(gps.location.lng(), 1, 5, num);
    snprintf(buf, sizeof(buf), "Lon: %s", num);
    oledLine(4, buf);
    feedGps();
    if (gps.speed.isValid()) {
      dtostrf(gps.speed.kmph(), 1, 1, num);
      snprintf(buf, sizeof(buf), "Spd: %s km/h", num);
      oledLine(5, buf);
    } else {
      oledLine(5, "Spd: --");
    }
  } else {
    oledLine(3, "Lat: --");
    oledLine(4, "Lon: --");
    oledLine(5, "Spd: --");
  }
  feedGps();
}

static void reportGps() {
  bool locValid = gps.location.isValid();
  unsigned long locAge = locValid ? gps.location.age() : 0;
  bool fix = locValid && locAge <= FIX_MAX_AGE_MS;

  printHeader(F("gps"));
  Serial.print(F(",\"fix\":"));
  Serial.print(fix ? F("true") : F("false"));
  if (fix) {
    Serial.print(F(",\"lat\":"));
    Serial.print(gps.location.lat(), 6);
    Serial.print(F(",\"lon\":"));
    Serial.print(gps.location.lng(), 6);
    Serial.print(F(",\"speed_kmph\":"));
    if (gps.speed.isValid()) Serial.print(gps.speed.kmph(), 1);
    else Serial.print(F("null"));
  }
  Serial.print(F(",\"satellites\":"));
  if (gps.satellites.isValid()) Serial.print(gps.satellites.value());
  else Serial.print(F("null"));
  Serial.print(F(",\"hdop\":"));
  if (gps.hdop.isValid()) Serial.print(gps.hdop.hdop(), 1);
  else Serial.print(F("null"));
  Serial.print(F(",\"age_ms\":"));
  if (locValid) Serial.print(locAge);
  else Serial.print(F("null"));
  Serial.println(F("}"));

  feedGps();
  updateOled(fix, false);
}

void setup() {
  Serial.begin(USB_BAUD);
  gpsSerial.begin(GPS_BAUD);
  oledInit();
  printStatus(F("boot"));
  oledLine(0, "SafeRide " FW_VERSION);
  oledLine(1, "GPS: SEARCHING");
  oledLine(2, "Sats:-- HDOP:--");
  oledLine(3, "Lat: --");
  oledLine(4, "Lon: --");
  oledLine(5, "Spd: --");
  lastReportMs = millis();
  lastNoDataMs = millis();
}

void loop() {
  feedGps();
  unsigned long now = millis();

  bool noData = (now - lastCharMs > NO_DATA_TIMEOUT_MS) &&
                (anyChars || now > NO_DATA_TIMEOUT_MS);

  if (now - lastReportMs >= REPORT_INTERVAL_MS) {
    lastReportMs = now;
    if (noData) {
      if (now - lastNoDataMs >= NO_DATA_TIMEOUT_MS) {
        lastNoDataMs = now;
        printStatus(F("no_gps_data"));
      }
      updateOled(false, true);
    } else {
      reportGps();
    }
  }
}
