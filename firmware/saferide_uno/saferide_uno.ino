/*
  SafeRide UNO firmware 1.3.0
  Arduino UNO + NEO-6M GPS + I2C OLED. Reads GPS NMEA, prints one JSON line per
  second on USB serial (115200 baud) and shows a short status on the OLED.

  PROTOTYPE - NOT A CERTIFIED SAFETY DEVICE.

  Wiring
    NEO-6M TX  -> UNO D2   (NeoSWSerial RX)
    NEO-6M RX  -> not connected (D3 is reserved as the unused NeoSWSerial TX)
    NEO-6M GND -> UNO GND
    NEO-6M VCC -> see the voltage note below
    OLED SDA   -> UNO A4
    OLED SCL   -> UNO A5
    OLED GND   -> UNO GND
    OLED VCC   -> see the voltage note below
    D1 (TX)    -> ESP32-CAM U0R through a 5 V -> 3.3 V divider (1 k in series, 2 k to GND)
                 or a level shifter. The CAM gets the same lines as USB.
    MPU-6050 (optional, not fitted today): SDA/SCL on A4/A5 (shared bus), AD0 low
                 -> I2C address 0x68. Enables impact detection when present.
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
    "NeoSWSerial"  (SlashDevin)   - replaces SoftwareSerial: it keeps interrupts
                                    enabled during GPS byte reception, so USB command
                                    bytes (115200 baud, 2-byte HW buffer) are not
                                    dropped. SoftwareSerial blocked interrupts ~1 ms
                                    per GPS byte and corrupted host commands.
    Wire ships with the AVR core.

  Serial protocol: see README.md in this folder (newline-delimited JSON).
*/

#include <Wire.h>
#include <EEPROM.h>
#include <NeoSWSerial.h>
#include <TinyGPSPlus.h>
#include "SSD1306AsciiWire.h"

// ---------------------------------------------------------------- config ---
#define FW_VERSION      "1.3.0"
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

// Boot-time OLED self-test: shows "SUCCESSFUL" for OLED_SELF_TEST_MS at power-up
// if the display answered on I2C. Set OLED_SELF_TEST to 0 to skip it.
#define OLED_SELF_TEST       1
#define OLED_SELF_TEST_MS    2000UL

#define REPORT_INTERVAL_MS   1000UL
#define FIX_MAX_AGE_MS       2000UL
#define NO_DATA_TIMEOUT_MS   5000UL

// Diagnostics: "diag" JSON line every DIAG_INTERVAL_MS, OLED re-probed every
// OLED_CHECK_MS (detects a display that drops off the bus or appears late).
#define DIAG_INTERVAL_MS     10000UL
#define OLED_CHECK_MS        2000UL
#define I2C_TIMEOUT_US       3000UL

// Crash detection (heuristic, prototype)
#define CRASH_SPEED_BEFORE_KMPH  25.0f   // previous 1 s sample at or above this ...
#define CRASH_SPEED_AFTER_KMPH   5.0f    // ... and current sample at or below this
#define CRASH_MAX_DT_MS          2500UL  // samples must be this close together
#define CRASH_CANCEL_MS          10000UL // cancel() works, alert shown, only this long after a crash
#define CRASH_COOLDOWN_MS        30000UL // no new crash is detected within this long of the previous one
#define EVENT_POS_MAX_AGE_MS     300000UL // older last fix: crash lat/lon go out as null (fix_age_ms stays)
#define UTC_MAX_AGE_MS           2000UL
#define BOOT_MAGIC               0x5A52   // EEPROM bytes 0-1; bytes 2-3 hold the uint16 boot counter
#define IMU_ADDRESS              0x68
#define IMU_SAMPLE_MS            20UL
#define IMU_IMPACT_G             4.0f
#define IMU_PEAK_WINDOW_MS       100UL
#define CMD_MAX                  40
// ---------------------------------------------------------------------------

NeoSWSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;
TinyGPSCustom satsInView(gps, "GPGSV", 3);   // satellites in view
SSD1306AsciiWire oled;

bool oledOk = false;
bool imuOk = false;
unsigned long lastCharMs = 0;      // millis() of last GPS byte (0 = none yet)
bool anyChars = false;
unsigned long lastReportMs = 0;
unsigned long lastNoDataMs = 0;
unsigned long lastDiagMs = 0;
unsigned long lastOledCheckMs = 0;
unsigned long lastImuMs = 0;
uint8_t lastI2cErr = 0;            // last Wire.endTransmission() code (0 = ok)

// Simulation (host-driven fake GPS fix)
bool simOn = false;
float simLat = 0.0f, simLon = 0.0f, simSpeed = 0.0f;

// Last valid real fix (for crash events)
bool haveLast = false;
float lastLat = 0.0f, lastLon = 0.0f;
unsigned long lastFixAt = 0;       // millis() of that fix (millis() - gps.location.age())

uint16_t bootId = 0;               // EEPROM boot counter, bumped once per boot

// Previous 1 s speed sample (GPS-deceleration detector)
bool prevOk = false;
float prevSpeed = 0.0f;
unsigned long prevMs = 0;

// Crash state
enum { SRC_GPS = 0, SRC_IMPACT = 1, SRC_SIM = 2 };
uint16_t crashId = 0;
bool crashEver = false;
unsigned long crashMs = 0;         // start of the last crash (cancel window + cooldown)
bool alertActive = false;
bool alertSim = false;
bool impactPending = false;
unsigned long impactStartMs = 0;
float impactPeak = 0.0f;

// Command line accumulator
char cmdBuf[CMD_MAX + 1];
uint8_t cmdLen = 0;
bool cmdOverflow = false;

// OLED line cache: 6 text lines of up to 21 chars (+NUL)
#define OLED_LINES 6
#define OLED_COLS  21
char oledShown[OLED_LINES][OLED_COLS + 1];

// One reading of the position source (real GPS, or the simulation).
struct Sample {
  bool fix, locValid, spdOk;
  float lat, lon, spd;
  unsigned long age;
};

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

// Boot counter: EEPROM bytes 0-1 magic, 2-3 count. Once per boot; wraps 65535 -> 0.
static void bumpBootCounter() {
  uint16_t magic = 0, n = 0;
  EEPROM.get(0, magic);
  if (magic == BOOT_MAGIC) EEPROM.get(2, n);
  else EEPROM.put(0, (uint16_t)BOOT_MAGIC);
  n++;
  EEPROM.put(2, n);
  bootId = n;
}

// Writes "YYYY-MM-DDTHH:MM:SSZ" into buf (21 bytes) when the GPS date and time are
// valid and fresh; returns false (buf untouched) otherwise. Never in simulation.
static bool utcNow(char *buf) {
  if (simOn || !gps.date.isValid() || !gps.time.isValid()) return false;
  if (gps.date.age() >= UTC_MAX_AGE_MS || gps.time.age() >= UTC_MAX_AGE_MS) return false;
  // Before the receiver knows the date, the NEO-6M sends empty RMC date fields and TinyGPSPlus
  // still marks them valid, as 2000-00-00. Only send a real calendar date.
  if (gps.date.year() < 2024 || gps.date.month() < 1 || gps.date.month() > 12 || gps.date.day() < 1 ||
      gps.date.day() > 31 || gps.time.hour() > 23 || gps.time.minute() > 59 || gps.time.second() > 59) {
    return false;
  }
  snprintf_P(buf, 21, PSTR("%04u-%02u-%02uT%02u:%02u:%02uZ"), (unsigned)gps.date.year(),
             (unsigned)gps.date.month(), (unsigned)gps.date.day(), (unsigned)gps.time.hour(),
             (unsigned)gps.time.minute(), (unsigned)gps.time.second());
  return true;
}

static void printUtc() {
  char u[21];
  Serial.print(F(",\"utc\":"));
  if (utcNow(u)) {
    Serial.print('"');
    Serial.print(u);
    Serial.print('"');
  } else {
    Serial.print(F("null"));
  }
}

static void printStatus(const __FlashStringHelper *status) {
  printHeader(F("status"));
  Serial.print(F(",\"status\":\""));
  Serial.print(status);
  Serial.println(F("\"}"));
}

static void printBoot() {
  printHeader(F("status"));
  Serial.print(F(",\"status\":\"boot\",\"boot\":"));
  Serial.print(bootId);
  Serial.println('}');
}

static void printNumOrNull(float v, uint8_t digits) {
  if (isnan(v)) Serial.print(F("null"));
  else Serial.print(v, digits);
}

// {"type":"ack","cmd":"<name>","ok":true[,"info":"..."]}
static void ackOk(const char *name, const __FlashStringHelper *info = NULL) {
  printHeader(F("ack"));
  Serial.print(F(",\"cmd\":\""));
  Serial.print(name);
  Serial.print(F("\",\"ok\":true"));
  if (info) {
    Serial.print(F(",\"info\":\""));
    Serial.print(info);
    Serial.print('"');
  }
  Serial.println(F("}"));
}

static void ackErr(const char *name, const __FlashStringHelper *err) {
  printHeader(F("ack"));
  Serial.print(F(",\"cmd\":\""));
  Serial.print(name);
  Serial.print(F("\",\"ok\":false,\"error\":\""));
  Serial.print(err);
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

static void oledForceRedraw() {
  for (uint8_t i = 0; i < OLED_LINES; i++) oledShown[i][0] = '\x01';
}

// Probe the OLED address. Returns the Wire.endTransmission() code:
// 0 ok, 2 address NACK, 3 data NACK, 4 other, 5 timeout.
static uint8_t oledProbe() {
  Wire.beginTransmission(OLED_I2C_ADDRESS);
  lastI2cErr = Wire.endTransmission();
  return lastI2cErr;
}

// (Re)initialise the display controller and force a full redraw.
static void oledStart() {
  oled.begin(&OLED_PANEL, OLED_I2C_ADDRESS);
  oled.setFont(Adafruit5x7);
  oled.clear();
  oledForceRedraw();
  oledOk = true;
}

static void oledInit() {
  Wire.begin();
  Wire.setClock(400000L);
  Wire.setWireTimeout(I2C_TIMEOUT_US, true);   // a stuck bus can never hang loop()
  if (oledProbe() != 0) {
    oledOk = false;        // not found: keep running over serial only
    return;
  }
  oledStart();
}

// ---------------------------------------------------------------- MPU-6050 ---
// Probe + configure once at boot: wake (PWR_MGMT_1=0), +-16 g (ACCEL_CONFIG=0x18).
static bool imuInit() {
  Wire.beginTransmission(IMU_ADDRESS);
  Wire.write((uint8_t)0x6B);
  Wire.write((uint8_t)0x00);
  if (Wire.endTransmission() != 0) return false;
  Wire.beginTransmission(IMU_ADDRESS);
  Wire.write((uint8_t)0x1C);
  Wire.write((uint8_t)0x18);
  return Wire.endTransmission() == 0;
}

// Acceleration magnitude in g (2048 LSB/g at +-16 g).
static bool imuReadG(float &g) {
  Wire.beginTransmission(IMU_ADDRESS);
  Wire.write((uint8_t)0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((uint8_t)IMU_ADDRESS, (uint8_t)6) != 6) return false;
  int16_t v[3];
  for (uint8_t i = 0; i < 3; i++) {
    uint8_t hi = Wire.read();
    uint8_t lo = Wire.read();
    v[i] = (int16_t)(((uint16_t)hi << 8) | lo);
  }
  float x = v[0], y = v[1], z = v[2];
  g = sqrt(x * x + y * y + z * z) / 2048.0f;
  return true;
}

// Classic AVR free-memory estimate (gap between heap end and stack pointer).
static int freeRam() {
  extern int __heap_start, *__brkval;
  int v;
  return (int)&v - (__brkval == 0 ? (int)&__heap_start : (int)__brkval);
}

static void printDiag(const __FlashStringHelper *event) {
  printHeader(F("diag"));
  Serial.print(F(",\"event\":\""));
  Serial.print(event);
  Serial.print(F("\",\"oled\":\""));
  Serial.print(oledOk ? F("ok") : F("missing"));
  Serial.print(F("\",\"imu\":\""));
  Serial.print(imuOk ? F("ok") : F("none"));
  Serial.print(F("\",\"gps_chars\":"));
  Serial.print((unsigned long)gps.charsProcessed());
  Serial.print(F(",\"gps_ok\":"));
  Serial.print((unsigned long)gps.passedChecksum());
  Serial.print(F(",\"gps_bad\":"));
  Serial.print((unsigned long)gps.failedChecksum());
  Serial.print(F(",\"uptime_s\":"));
  Serial.print(millis() / 1000UL);
  Serial.print(F(",\"free_ram\":"));
  Serial.print(freeRam());
  if (!oledOk) {
    Serial.print(F(",\"i2c_err\":"));
    Serial.print(lastI2cErr);
  }
  Serial.println(F("}"));
}

// Big alert screen (only while alertActive).
static void drawAlert() {
  if (!oledOk) return;
  oled.clear();
  oled.set2X();
  oled.setCursor(0, 0);
  oled.print(F("CRASH"));
  oled.setCursor(0, 2);
  oled.print(alertSim ? F("SIMULATED") : F("DETECTED"));
  oled.set1X();
  oled.setCursor(0, 5);
  oled.print(F("cancel() to clear"));
}

static void endAlert() {
  alertActive = false;
  if (oledOk) {
    oled.clear();
    oledForceRedraw();       // normal screen redraws on the next report
  }
}

// Every OLED_CHECK_MS: notice a display that stopped answering, or one that
// started answering after a failed boot, and recover it without a reset.
static void checkOled() {
  uint8_t err = oledProbe();
  if (oledOk && err != 0) {
    oledOk = false;
    printDiag(F("oled_lost"));
  } else if (!oledOk && err == 0) {
    oledStart();           // sets oledOk and clears the oledShown cache
    if (alertActive) drawAlert();
    printDiag(F("oled_recovered"));
  }
}

// Draws a big "SUCCESSFUL" so you can confirm the OLED wiring, address and
// panel type at a glance. Only runs if the display answered. Keeps reading the
// GPS while it waits so the GPS RX buffer does not overflow.
static void oledSelfTest() {
  if (!oledOk) return;
  oled.clear();
  oled.setCursor(0, 0);
  oled.print(F("SafeRide " FW_VERSION));
  oled.setCursor(0, 1);
  oled.print(F("OLED self-test"));
  oled.set2X();                 // 12 px per char: 10 chars fill 120 of 128 px
  oled.setCursor(4, 3);
  oled.print(F("SUCCESSFUL"));
  oled.set1X();
  oled.setCursor(0, 7);
  oled.print(F("Starting GPS..."));

  unsigned long start = millis();
  while (millis() - start < OLED_SELF_TEST_MS) feedGps();

  oled.clear();
  oledForceRedraw();            // normal screen redraws in full afterwards
  if (alertActive) drawAlert();
}

// Fill s from the simulation if on, else from the real GPS.
static void takeSample(Sample &s) {
  if (simOn) {
    s.fix = true; s.locValid = true; s.spdOk = true;
    s.lat = simLat; s.lon = simLon; s.spd = simSpeed; s.age = 0;
    return;
  }
  s.locValid = gps.location.isValid();
  s.age = s.locValid ? gps.location.age() : 0;
  s.fix = s.locValid && s.age <= FIX_MAX_AGE_MS;
  s.spdOk = false;
  s.lat = s.lon = s.spd = 0.0f;
  if (s.fix) {
    s.lat = gps.location.lat();
    s.lon = gps.location.lng();
    s.spdOk = gps.speed.isValid();
    if (s.spdOk) s.spd = gps.speed.kmph();
    haveLast = true;
    lastFixAt = millis() - gps.location.age();
    lastLat = s.lat;
    lastLon = s.lon;
  }
}

static void updateOled(const Sample &s, bool noData) {
  if (alertActive) return;      // the alert screen owns the display
  char buf[OLED_COLS + 1];
  char num[12];

  oledLine(0, "SafeRide " FW_VERSION);
  snprintf_P(buf, sizeof(buf), PSTR("%s%s"),
             noData ? "GPS: NO DATA" : (s.fix ? "GPS: FIX" : "GPS: SEARCHING"),
             simOn ? " SIM" : "");
  oledLine(1, buf);
  feedGps();

  // Line 2: satellites used / in view, HDOP
  char sats[6], view[6], hd[8];
  if (gps.satellites.isValid()) { itoa((int)gps.satellites.value(), sats, 10); }
  else { strcpy_P(sats, PSTR("--")); }
  if (satsInView.isValid()) { itoa(atoi(satsInView.value()), view, 10); }
  else { strcpy_P(view, PSTR("--")); }
  if (gps.hdop.isValid()) { dtostrf(gps.hdop.hdop(), 1, 1, hd); }
  else { strcpy_P(hd, PSTR("--")); }
  snprintf_P(buf, sizeof(buf), PSTR("Sats:%s/%s HDOP:%s"), sats, view, hd);
  oledLine(2, buf);
  feedGps();

  if (s.fix) {
    dtostrf(s.lat, 1, 5, num);
    snprintf_P(buf, sizeof(buf), PSTR("Lat: %s"), num);
    oledLine(3, buf);
    feedGps();
    dtostrf(s.lon, 1, 5, num);
    snprintf_P(buf, sizeof(buf), PSTR("Lon: %s"), num);
    oledLine(4, buf);
    feedGps();
    if (s.spdOk) {
      dtostrf(s.spd, 1, 1, num);
      snprintf_P(buf, sizeof(buf), PSTR("Spd: %s km/h"), num);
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

static void printGps(const Sample &s) {
  printHeader(F("gps"));
  Serial.print(F(",\"fix\":"));
  Serial.print(s.fix ? F("true") : F("false"));
  if (s.fix) {
    Serial.print(F(",\"lat\":"));
    Serial.print(s.lat, 6);
    Serial.print(F(",\"lon\":"));
    Serial.print(s.lon, 6);
    Serial.print(F(",\"speed_kmph\":"));
    if (s.spdOk) Serial.print(s.spd, 1);
    else Serial.print(F("null"));
  }
  Serial.print(F(",\"satellites\":"));
  if (gps.satellites.isValid()) Serial.print(gps.satellites.value());
  else Serial.print(F("null"));
  Serial.print(F(",\"sats_view\":"));
  if (satsInView.isValid()) Serial.print(atoi(satsInView.value()));
  else Serial.print(F("null"));
  Serial.print(F(",\"hdop\":"));
  if (gps.hdop.isValid()) Serial.print(gps.hdop.hdop(), 1);
  else Serial.print(F("null"));
  Serial.print(F(",\"age_ms\":"));
  if (s.locValid) Serial.print(s.age);
  else Serial.print(F("null"));
  printUtc();
  if (simOn) Serial.print(F(",\"sim\":true"));
  Serial.println(F("}"));
}

// ------------------------------------------------------------------- crash ---
static bool cooldownActive(unsigned long now) {
  return crashEver && (now - crashMs < CRASH_COOLDOWN_MS);
}

static void fireCrash(uint8_t src, float before, float after, float peak) {
  crashId++;
  crashMs = millis();
  crashEver = true;
  alertActive = true;
  alertSim = (src == SRC_SIM);

  // Position age: how old the last valid fix is. Too old: lat/lon are null but the age
  // is still reported, so the server knows a fix once existed.
  bool haveAge = simOn || haveLast;
  unsigned long fixAge = simOn ? 0UL : (haveLast ? millis() - lastFixAt : 0UL);
  if (fixAge > 2147483647UL) fixAge = 2147483647UL;
  bool havePos = haveAge && fixAge <= EVENT_POS_MAX_AGE_MS;
  float lat = simOn ? simLat : lastLat;
  float lon = simOn ? simLon : lastLon;

  printHeader(F("event"));
  Serial.print(F(",\"event\":\"crash\",\"id\":"));
  Serial.print(crashId);
  Serial.print(F(",\"boot\":"));
  Serial.print(bootId);
  Serial.print(F(",\"source\":\""));
  Serial.print(src == SRC_GPS ? F("gps_decel") : (src == SRC_IMPACT ? F("impact") : F("simulated")));
  Serial.print(F("\",\"speed_before\":"));
  printNumOrNull(before, 1);
  Serial.print(F(",\"speed_after\":"));
  printNumOrNull(after, 1);
  Serial.print(F(",\"peak_g\":"));
  printNumOrNull(peak, 2);
  Serial.print(F(",\"lat\":"));
  printNumOrNull(havePos ? lat : NAN, 6);
  Serial.print(F(",\"lon\":"));
  printNumOrNull(havePos ? lon : NAN, 6);
  Serial.print(F(",\"fix_age_ms\":"));
  if (haveAge) Serial.print(fixAge);
  else Serial.print(F("null"));
  printUtc();
  Serial.println(F("}"));
  drawAlert();
}

// GPS deceleration: runs once per 1 s report with that report's speed.
static void detectDecel(const Sample &s) {
  unsigned long now = millis();
  if (s.fix && s.spdOk) {
    if (prevOk && prevSpeed >= CRASH_SPEED_BEFORE_KMPH && s.spd <= CRASH_SPEED_AFTER_KMPH &&
        now - prevMs <= CRASH_MAX_DT_MS && !cooldownActive(now)) {
      fireCrash(SRC_GPS, prevSpeed, s.spd, NAN);
    }
    prevOk = true;
    prevSpeed = s.spd;
    prevMs = now;
  } else {
    prevOk = false;
  }
}

// Impact: sample every IMU_SAMPLE_MS; on >= IMU_IMPACT_G track the peak for
// IMU_PEAK_WINDOW_MS, then report.
static void imuTick(unsigned long now) {
  if (!imuOk || now - lastImuMs < IMU_SAMPLE_MS) return;
  lastImuMs = now;
  float g;
  if (!imuReadG(g)) return;
  if (impactPending) {
    if (g > impactPeak) impactPeak = g;
    if (now - impactStartMs >= IMU_PEAK_WINDOW_MS) {
      impactPending = false;
      if (!cooldownActive(now)) fireCrash(SRC_IMPACT, prevOk ? prevSpeed : NAN, NAN, impactPeak);
    }
  } else if (g >= IMU_IMPACT_G && !cooldownActive(now)) {
    impactPending = true;
    impactStartMs = now;
    impactPeak = g;
  }
}

static void reportGps() {
  Sample s;
  takeSample(s);
  printGps(s);
  feedGps();
  detectDecel(s);
  updateOled(s, false);
}

// ---------------------------------------------------------------- commands ---
static bool parseNum(char *&p, float &out) {
  char *end;
  double d = strtod(p, &end);
  if (end == p) return false;
  while (*end == ' ' || *end == '\t') end++;
  p = end;
  out = (float)d;
  return true;
}

static void cmdSim(const char *name, char *args) {
  if (strcmp_P(args, PSTR("off")) == 0) {
    if (simOn) prevOk = false;
    simOn = false;
    ackOk(name);
    return;
  }
  float v[3];
  uint8_t n = 0;
  char *p = args;
  for (;;) {
    if (n >= 3 || !parseNum(p, v[n])) { n = 0; break; }
    n++;
    if (*p == '\0') break;
    if (*p != ',') { n = 0; break; }
    p++;
  }
  float lat = simLat, lon = simLon, spd = 0.0f;
  bool ok = false;
  if (n == 1) { spd = v[0]; ok = true; }
  else if (n == 3) { lat = v[0]; lon = v[1]; spd = v[2]; ok = true; }
  if (ok && !(lat >= -90.0f && lat <= 90.0f && lon >= -180.0f && lon <= 180.0f &&
              spd >= 0.0f && spd <= 400.0f)) ok = false;   // also rejects NaN
  if (!ok) { ackErr(name, F("bad args")); return; }
  if (!simOn) prevOk = false;
  simOn = true;
  simLat = lat; simLon = lon; simSpeed = spd;
  ackOk(name);
}

static void handleCommand() {
  char *s = cmdBuf;
  while (*s == ' ' || *s == '\t') s++;
  char *e = s + strlen(s);
  while (e > s && (e[-1] == ' ' || e[-1] == '\t')) *--e = '\0';
  if (e == s) return;                       // blank line: not a command
  for (char *p = s; *p; p++) *p = (char)tolower((unsigned char)*p);

  char *args = NULL;
  bool malformed = false;
  char *paren = strchr(s, '(');
  if (paren) {
    if (e[-1] != ')') malformed = true;
    else { args = paren + 1; e[-1] = '\0'; *paren = '\0'; }
    char *n = paren;
    while (n > s && (n[-1] == ' ' || n[-1] == '\t')) *--n = '\0';
  }
  if (args) {
    while (*args == ' ' || *args == '\t') args++;
    char *ae = args + strlen(args);
    while (ae > args && (ae[-1] == ' ' || ae[-1] == '\t')) *--ae = '\0';
  }

  bool known = !malformed;
  const bool noArgs = (args == NULL || *args == '\0');
  if (known) {
    if (strcmp_P(s, PSTR("sim")) == 0) { cmdSim(s, args ? args : (char *)""); return; }
    if (strcmp_P(s, PSTR("help")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      ackOk(s, F("help() status() diag() crash() cancel() sim(spd) sim(lat,lon,spd) sim(off) selftest()"));
      return;
    }
    if (strcmp_P(s, PSTR("status")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      ackOk(s);
      Sample smp;
      takeSample(smp);
      printGps(smp);
      printDiag(F("request"));
      return;
    }
    if (strcmp_P(s, PSTR("diag")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      ackOk(s);
      printDiag(F("request"));
      return;
    }
    if (strcmp_P(s, PSTR("crash")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      ackOk(s);
      Sample smp;
      takeSample(smp);
      float sp = (smp.fix && smp.spdOk) ? smp.spd : NAN;
      fireCrash(SRC_SIM, sp, sp, NAN);
      return;
    }
    if (strcmp_P(s, PSTR("cancel")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      if (alertActive && millis() - crashMs < CRASH_CANCEL_MS) {
        ackOk(s);
        printHeader(F("event"));
        Serial.print(F(",\"event\":\"crash_cancelled\",\"id\":"));
        Serial.print(crashId);
        Serial.print(F(",\"boot\":"));
        Serial.print(bootId);
        Serial.println(F("}"));
        endAlert();
      } else {
        ackErr(s, F("no active crash"));
      }
      return;
    }
    if (strcmp_P(s, PSTR("selftest")) == 0) {
      if (!noArgs) { ackErr(s, F("bad args")); return; }
      if (!oledOk) { ackErr(s, F("oled missing")); return; }
      ackOk(s);
      oledSelfTest();
      return;
    }
  }
  for (char *p = s; *p; p++) {              // keep the echoed name JSON-safe
    if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '_')) *p = '_';
  }
  ackErr(s, F("unknown command"));
}

// Non-blocking: consumes only what is already in the UART buffer.
static void pollSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      if (cmdOverflow) ackErr("?", F("too long"));
      else if (cmdLen > 0) { cmdBuf[cmdLen] = '\0'; handleCommand(); }
      cmdLen = 0;
      cmdOverflow = false;
    } else if (c == '\r' || cmdOverflow) {
      // ignore CR; discard the rest of an over-long line
    } else if (cmdLen < CMD_MAX) {
      cmdBuf[cmdLen++] = c;
    } else {
      cmdOverflow = true;
    }
  }
}

void setup() {
  Serial.begin(USB_BAUD);
  bumpBootCounter();
  gpsSerial.begin(GPS_BAUD);
  oledInit();
  imuOk = imuInit();
  printBoot();
#if OLED_SELF_TEST
  oledSelfTest();
#endif
  printDiag(F("boot"));
  oledLine(0, "SafeRide " FW_VERSION);
  oledLine(1, "GPS: SEARCHING");
  oledLine(2, "Sats:--/-- HDOP:--");
  oledLine(3, "Lat: --");
  oledLine(4, "Lon: --");
  oledLine(5, "Spd: --");
  lastReportMs = millis();
  lastNoDataMs = millis();
  lastDiagMs = millis();
  lastOledCheckMs = millis();
}

void loop() {
  feedGps();
  pollSerial();
  unsigned long now = millis();

  bool noData = (now - lastCharMs > NO_DATA_TIMEOUT_MS) &&
                (anyChars || now > NO_DATA_TIMEOUT_MS);

  if (alertActive && now - crashMs >= CRASH_CANCEL_MS) endAlert();

  imuTick(now);

  if (now - lastOledCheckMs >= OLED_CHECK_MS) {
    lastOledCheckMs = now;
    checkOled();
    feedGps();
  }

  if (now - lastDiagMs >= DIAG_INTERVAL_MS) {
    lastDiagMs = now;
    printDiag(F("periodic"));
    feedGps();
  }

  if (now - lastReportMs >= REPORT_INTERVAL_MS) {
    lastReportMs = now;
    if (noData && !simOn) {
      if (now - lastNoDataMs >= NO_DATA_TIMEOUT_MS) {
        lastNoDataMs = now;
        printStatus(F("no_gps_data"));
      }
      Sample s;
      takeSample(s);
      updateOled(s, true);
    } else {
      reportGps();
    }
  }
}
