/*
  SafeRide ESP32 firmware 2.3.0
  ESP32 DevKit + NEO-6M GPS + I2C OLED (+ optional MPU-6050). Reads GPS NMEA, prints one
  JSON line per second on USB serial (115200 baud), shows a short status on the OLED and,
  when configured, uploads to the Convex backend over Wi-Fi + HTTPS from a task on core 0.
  The same JSON lines are also sent over Bluetooth LE (Nordic UART Service) to the phone app,
  which may send a safe subset of the commands back (see ble.cpp / README.md).

  PROTOTYPE - NOT A CERTIFIED SAFETY DEVICE.

  Wiring (see README.md for the full table and power notes)
    NEO-6M TX  -> GPIO16 (UART2 RX)      NEO-6M RX -> GPIO17 (UART2 TX, optional)
    OLED / MPU-6050 SDA -> GPIO21        SCL -> GPIO22      (shared I2C bus)
    All modules share GND with the ESP32. GPS VCC: 3.3 V, or 5 V if its TX is 3.3 V logic.

  Libraries: TinyGPSPlus (Mikal Hart), SSD1306Ascii (Bill Greiman), NimBLE-Arduino 2.x
  (h2zero). WiFi, HTTPClient, Preferences and Wire ship with the ESP32 Arduino core.
  Wi-Fi + TLS + BLE need a larger app partition than the default (use min_spiffs).

  Serial protocol and commands: see README.md in this folder (newline-delimited JSON).
*/

#include <Wire.h>
#include <HardwareSerial.h>
#include <TinyGPSPlus.h>
#include <esp_log.h>
#include <stdarg.h>
#include "SSD1306AsciiWire.h"
#include "cloud.h"
#include "ble.h"

// ---------------------------------------------------------------- config ---
#define FW_VERSION      "2.3.0"
#define DEVICE_NAME     "SafeRide-ESP32"

#define GPS_RX_PIN      16       // ESP32 receives from GPS TX
#define GPS_TX_PIN      17       // to GPS RX (not required)
#define GPS_BAUD        9600
#define USB_BAUD        115200
#define I2C_SDA_PIN     21
#define I2C_SCL_PIN     22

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
// Bus timeout: a stuck I2C bus can never hang loop(). The ESP32 timeout covers a whole
// transaction (a 21-byte OLED line at 400 kHz takes ~0.5 ms), so 20 ms is generous.
#define I2C_TIMEOUT_MS       20

// Crash detection (heuristic, prototype)
#define CRASH_SPEED_BEFORE_KMPH  25.0f   // previous 1 s sample at or above this ...
#define CRASH_SPEED_AFTER_KMPH   5.0f    // ... and current sample at or below this
#define CRASH_MAX_DT_MS          2500UL  // samples must be this close together
#define CRASH_CANCEL_MS          10000UL // rider cancel window: cancel() works, alert shown, then it ends
#define CRASH_COOLDOWN_MS        30000UL // no new crash is reported within this long of the previous one
#define IMU_ADDRESS              0x68
#define IMU_SAMPLE_MS            20UL
#define IMU_IMPACT_G             4.0f
#define IMU_PEAK_WINDOW_MS       100UL
#define CMD_MAX                  200
// ---------------------------------------------------------------------------

HardwareSerial gpsSerial(2);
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
double simLat = 0.0, simLon = 0.0;
float simSpeed = 0.0f;

// Last valid real fix (for crash events)
bool haveLast = false;
double lastLat = 0.0, lastLon = 0.0;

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
uint16_t cmdLen = 0;
bool cmdOverflow = false;
bool cmdFromBle = false;           // set only while handleCommand() runs a line that came over BLE

// BLE command line accumulator (separate from cmdBuf so a half-typed serial line survives)
char bleBuf[CMD_MAX + 1];
uint16_t bleLen = 0;
bool bleOverflow = false;

// OLED line cache: 6 text lines of up to 21 chars (+NUL)
#define OLED_LINES 6
#define OLED_COLS  21
char oledShown[OLED_LINES][OLED_COLS + 1];

// One reading of the position source (real GPS, or the simulation).
struct Sample {
  bool fix, locValid, spdOk;
  double lat, lon;
  float spd;
  unsigned long age;
};

// ------------------------------------------------------------ line output ---
// Every serial line is built in a buffer and written with one call.
struct Line {
  char b[CLOUD_MSG_MAX + 1];
  size_t n;
  Line() : n(0) { b[0] = '\0'; }
  __attribute__((format(printf, 2, 3))) void add(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(b + n, sizeof(b) - 1 - n, fmt, ap);
    va_end(ap);
    if (r > 0) n += ((size_t)r < sizeof(b) - 1 - n) ? (size_t)r : (sizeof(b) - 1 - n);
    b[n] = '\0';
  }
  void num(double v, int digits) {          // number, or null for NaN
    if (isnan(v)) add("null");
    else add("%.*f", digits, v);
  }
  // JSON string contents (escapes quote, backslash and control characters)
  void esc(const char *s) {
    for (; *s; s++) {
      unsigned char ch = (unsigned char)*s;
      if (ch == '"' || ch == '\\') add("\\%c", ch);
      else if (ch < 0x20) add("\\u%04x", ch);
      else add("%c", ch);
    }
  }
  void end() { add("}"); }
  void send() {
    b[n++] = '\n';
    Serial.write((const uint8_t *)b, n);
    bleSendLine(b, n);                     // queues for the phone; no-op unless connected
    n--;
    b[n] = '\0';
  }
};

static void header(Line &l, const char *type) {
  l.add("{\"device\":\"" DEVICE_NAME "\",\"fw\":\"" FW_VERSION "\",\"type\":\"%s\"", type);
}

static void printStatus(const char *status, int http = 0) {
  Line l;
  header(l, "status");
  l.add(",\"status\":\"%s\"", status);
  if (http > 0) l.add(",\"http\":%d", http);
  l.end();
  l.send();
}

// {"type":"ack","cmd":"<name>","ok":true[,"info":"..."]}
static void ackOk(const char *name, const char *info = NULL) {
  Line l;
  header(l, "ack");
  l.add(",\"cmd\":\"%s\",\"ok\":true", name);
  if (info) l.add(",\"info\":\"%s\"", info);
  l.end();
  l.send();
}

static void ackErr(const char *name, const char *err) {
  Line l;
  header(l, "ack");
  l.add(",\"cmd\":\"%s\",\"ok\":false,\"error\":\"%s\"", name, err);
  l.end();
  l.send();
}

// Read everything waiting from the GPS (keeps the UART buffer from filling).
static void feedGps() {
  while (gpsSerial.available() > 0) {
    gps.encode(gpsSerial.read());
    lastCharMs = millis();
    anyChars = true;
  }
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
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(400000L);
  Wire.setTimeOut(I2C_TIMEOUT_MS);               // a stuck bus can never hang loop()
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
  g = sqrtf(x * x + y * y + z * z) / 2048.0f;
  return true;
}

static void printDiag(const char *event) {
  CloudStats cs;
  cloudGetStats(cs);
  Line l;
  header(l, "diag");
  l.add(",\"event\":\"%s\",\"oled\":\"%s\",\"imu\":\"%s\"", event, oledOk ? "ok" : "missing", imuOk ? "ok" : "none");
  l.add(",\"gps_chars\":%lu,\"gps_ok\":%lu,\"gps_bad\":%lu", (unsigned long)gps.charsProcessed(),
        (unsigned long)gps.passedChecksum(), (unsigned long)gps.failedChecksum());
  l.add(",\"uptime_s\":%lu,\"free_ram\":%lu", millis() / 1000UL, (unsigned long)ESP.getFreeHeap());
  l.add(",\"wifi\":\"%s\",\"rssi\":", cs.wifi);
  if (cs.hasRssi) l.add("%d", cs.rssi);
  else l.add("null");
  l.add(",\"cloud\":\"%s\",\"uploads_ok\":%lu,\"uploads_failed\":%lu,\"last_http\":", cs.cloud,
        (unsigned long)cs.uploadsOk, (unsigned long)cs.uploadsFailed);
  if (cs.hasHttp) l.add("%d", cs.lastHttp);
  else l.add("null");
  if (!oledOk) l.add(",\"i2c_err\":%u", (unsigned)lastI2cErr);
  l.end();
  l.send();
}

// Big alert screen (only while alertActive).
static void drawAlert() {
  if (!oledOk) return;
  oled.clear();
  oled.set2X();
  oled.setCursor(0, 0);
  oled.print("CRASH");
  oled.setCursor(0, 2);
  oled.print(alertSim ? "SIMULATED" : "DETECTED");
  oled.set1X();
  oled.setCursor(0, 5);
  oled.print("cancel() to clear");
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
    printDiag("oled_lost");
  } else if (!oledOk && err == 0) {
    oledStart();           // sets oledOk and clears the oledShown cache
    if (alertActive) drawAlert();
    printDiag("oled_recovered");
  }
}

// Draws a big "SUCCESSFUL" so you can confirm the OLED wiring, address and
// panel type at a glance. Only runs if the display answered. Keeps reading the
// GPS while it waits so the GPS RX buffer does not overflow.
static void oledSelfTest() {
  if (!oledOk) return;
  oled.clear();
  oled.setCursor(0, 0);
  oled.print("SafeRide " FW_VERSION);
  oled.setCursor(0, 1);
  oled.print("OLED self-test");
  oled.set2X();                 // 12 px per char: 10 chars fill 120 of 128 px
  oled.setCursor(4, 3);
  oled.print("SUCCESSFUL");
  oled.set1X();
  oled.setCursor(0, 7);
  oled.print("Starting GPS...");

  unsigned long start = millis();
  while (millis() - start < OLED_SELF_TEST_MS) { feedGps(); delay(1); }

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
  s.lat = s.lon = 0.0;
  s.spd = 0.0f;
  if (s.fix) {
    s.lat = gps.location.lat();
    s.lon = gps.location.lng();
    s.spdOk = gps.speed.isValid();
    if (s.spdOk) s.spd = (float)gps.speed.kmph();
    haveLast = true;
    lastLat = s.lat;
    lastLon = s.lon;
  }
}

// Line 0 ends with a one-character Wi-Fi/cloud indicator in the last column:
//   ' ' cloud off   'w' connecting   'W' connected   '!' connected but uploads failing
static char cloudIndicator() {
  CloudStats cs;
  cloudGetStats(cs);
  if (strcmp(cs.cloud, "off") == 0) return ' ';
  if (strcmp(cs.wifi, "connected") != 0) return 'w';
  return strcmp(cs.cloud, "ready") == 0 ? 'W' : '!';
}

static void updateOled(const Sample &s, bool noData) {
  if (alertActive) return;      // the alert screen owns the display
  char buf[OLED_COLS + 8];
  char num[16];

  snprintf(buf, sizeof(buf), "%-20s%c", "SafeRide " FW_VERSION, cloudIndicator());
  oledLine(0, buf);
  snprintf(buf, sizeof(buf), "%s%s",
           noData ? "GPS: NO DATA" : (s.fix ? "GPS: FIX" : "GPS: SEARCHING"),
           simOn ? " SIM" : "");
  oledLine(1, buf);
  feedGps();

  // Line 2: satellites used / in view, HDOP
  char sats[8], view[8], hd[8];
  if (gps.satellites.isValid()) snprintf(sats, sizeof(sats), "%d", (int)gps.satellites.value());
  else strcpy(sats, "--");
  if (satsInView.isValid()) snprintf(view, sizeof(view), "%d", atoi(satsInView.value()));
  else strcpy(view, "--");
  if (gps.hdop.isValid()) snprintf(hd, sizeof(hd), "%.1f", gps.hdop.hdop());
  else strcpy(hd, "--");
  snprintf(buf, sizeof(buf), "Sats:%s/%s HDOP:%s", sats, view, hd);
  oledLine(2, buf);
  feedGps();

  if (s.fix) {
    snprintf(num, sizeof(num), "%.5f", s.lat);
    snprintf(buf, sizeof(buf), "Lat: %s", num);
    oledLine(3, buf);
    feedGps();
    snprintf(num, sizeof(num), "%.5f", s.lon);
    snprintf(buf, sizeof(buf), "Lon: %s", num);
    oledLine(4, buf);
    feedGps();
    if (s.spdOk) {
      snprintf(num, sizeof(num), "%.1f", s.spd);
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

// Prints the gps line and, unless it is simulated, hands it to the uploader.
// The server rejects sim:true readings, so uploading them would only waste calls.
static void printGps(const Sample &s, bool upload) {
  Line l;
  header(l, "gps");
  l.add(",\"fix\":%s", s.fix ? "true" : "false");
  if (s.fix) {
    l.add(",\"lat\":%.6f,\"lon\":%.6f,\"speed_kmph\":", s.lat, s.lon);
    if (s.spdOk) l.add("%.1f", s.spd);
    else l.add("null");
  }
  l.add(",\"satellites\":");
  if (gps.satellites.isValid()) l.add("%lu", (unsigned long)gps.satellites.value());
  else l.add("null");
  l.add(",\"sats_view\":");
  if (satsInView.isValid()) l.add("%d", atoi(satsInView.value()));
  else l.add("null");
  l.add(",\"hdop\":");
  if (gps.hdop.isValid()) l.add("%.1f", gps.hdop.hdop());
  else l.add("null");
  l.add(",\"age_ms\":");
  if (s.locValid) l.add("%lu", s.age);
  else l.add("null");
  if (simOn) l.add(",\"sim\":true");
  l.end();
  l.send();
  if (upload && !simOn) cloudSubmitTelemetry(l.b, l.n);
}

// Print an event line and queue it for upload (events are never skipped, even simulated ones).
static void sendEvent(Line &l) {
  l.send();
  if (!cloudSubmitEvent(l.b, l.n)) printStatus("event_queue_full");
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

  bool havePos = simOn || haveLast;
  double lat = simOn ? simLat : lastLat;
  double lon = simOn ? simLon : lastLon;

  Line l;
  header(l, "event");
  l.add(",\"event\":\"crash\",\"id\":%u,\"source\":\"%s\",\"speed_before\":", (unsigned)crashId,
        src == SRC_GPS ? "gps_decel" : (src == SRC_IMPACT ? "impact" : "simulated"));
  l.num(before, 1);
  l.add(",\"speed_after\":");
  l.num(after, 1);
  l.add(",\"peak_g\":");
  l.num(peak, 2);
  l.add(",\"lat\":");
  l.num(havePos ? lat : NAN, 6);
  l.add(",\"lon\":");
  l.num(havePos ? lon : NAN, 6);
  l.end();
  sendEvent(l);
  drawAlert();
}

// GPS deceleration: runs once per 1 s report with that report's speed. A crash found in
// simulated speeds is reported as "simulated", so the server stores it as a test and never
// alerts the emergency contacts.
static void detectDecel(const Sample &s) {
  unsigned long now = millis();
  if (s.fix && s.spdOk) {
    if (prevOk && prevSpeed >= CRASH_SPEED_BEFORE_KMPH && s.spd <= CRASH_SPEED_AFTER_KMPH &&
        now - prevMs <= CRASH_MAX_DT_MS && !cooldownActive(now)) {
      fireCrash(simOn ? SRC_SIM : SRC_GPS, prevSpeed, s.spd, NAN);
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
  printGps(s, true);
  feedGps();
  detectDecel(s);
  updateOled(s, false);
}

// ---------------------------------------------------------------- commands ---
static bool parseNum(char *&p, double &out) {
  char *end;
  double d = strtod(p, &end);
  if (end == p) return false;
  while (*end == ' ' || *end == '\t') end++;
  p = end;
  out = d;
  return true;
}

static void cmdSim(const char *name, char *args) {
  if (strcmp(args, "off") == 0) {
    if (simOn) prevOk = false;
    simOn = false;
    ackOk(name);
    return;
  }
  double v[3];
  uint8_t n = 0;
  char *p = args;
  for (;;) {
    if (n >= 3 || !parseNum(p, v[n])) { n = 0; break; }
    n++;
    if (*p == '\0') break;
    if (*p != ',') { n = 0; break; }
    p++;
  }
  double lat = simLat, lon = simLon, spd = 0.0;
  bool ok = false;
  if (n == 1) { spd = v[0]; ok = true; }
  else if (n == 3) { lat = v[0]; lon = v[1]; spd = v[2]; ok = true; }
  if (ok && !(lat >= -90.0 && lat <= 90.0 && lon >= -180.0 && lon <= 180.0 &&
              spd >= 0.0 && spd <= 400.0)) ok = false;   // also rejects NaN
  if (!ok) { ackErr(name, "bad args"); return; }
  if (!simOn) prevOk = false;
  simOn = true;
  if (n == 3) { simLat = lat; simLon = lon; }
  simSpeed = (float)spd;
  ackOk(name);
}

// ---- cloud configuration commands (word + space + rest of line) ----
static bool isConfigCommand(const char *w) {
  static const char *const names[] = {"ssid", "pass", "token", "url", "cloud", "interval", "config", "forget"};
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    if (strcmp(w, names[i]) == 0) return true;
  }
  return false;
}

static void printConfig() {
  CloudInfo ci;
  cloudGetInfo(ci);
  Line l;
  header(l, "config");
  l.add(",\"ssid\":\"");
  l.esc(ci.ssid);
  l.add("\",\"url\":\"");
  l.esc(ci.url);
  l.add("\",\"interval\":%u,\"cloud\":\"%s\",\"token_set\":%s,\"pass_set\":%s", (unsigned)ci.interval,
        ci.enabled ? "on" : "off", ci.tokenSet ? "true" : "false", ci.passSet ? "true" : "false");
  l.end();
  l.send();
}

// word is lower case; rest is the raw remainder of the line (secrets are never echoed).
static void handleConfigCommand(const char *word, char *rest) {
  // Trim trailing blanks for everything except ssid/pass, which may legitimately end in one.
  if (strcmp(word, "ssid") != 0 && strcmp(word, "pass") != 0) {
    char *e = rest + strlen(rest);
    while (e > rest && (e[-1] == ' ' || e[-1] == '\t')) *--e = '\0';
    while (*rest == ' ' || *rest == '\t') rest++;
  }
  const char *err = NULL;
  const char *info = NULL;

  if (strcmp(word, "ssid") == 0) {
    err = cloudSetSsid(rest);
  } else if (strcmp(word, "pass") == 0) {
    err = cloudSetPass(rest);
    if (!err) info = rest[0] ? "saved" : "cleared (open network)";
  } else if (strcmp(word, "token") == 0) {
    err = cloudSetToken(rest);
    if (!err) info = "saved";
  } else if (strcmp(word, "url") == 0) {
    err = cloudSetUrl(rest);
  } else if (strcmp(word, "cloud") == 0) {
    if (strcasecmp(rest, "on") == 0) err = cloudSetEnabled(true);
    else if (strcasecmp(rest, "off") == 0) err = cloudSetEnabled(false);
    else err = "usage: cloud on|off";
  } else if (strcmp(word, "interval") == 0) {
    char *end;
    long v = strtol(rest, &end, 10);
    if (rest[0] == '\0' || *end != '\0') err = "interval must be 10..3600";
    else err = cloudSetInterval(v);
  } else if (strcmp(word, "config") == 0 || strcmp(word, "forget") == 0) {
    if (rest[0] != '\0' && strcmp(rest, "()") != 0) err = "bad args";
    else if (strcmp(word, "forget") == 0) cloudForget();
    if (!err) {
      ackOk(word, strcmp(word, "forget") == 0 ? "cloud settings erased" : NULL);
      if (strcmp(word, "config") == 0) printConfig();
      return;
    }
  }
  if (err) ackErr(word, err);
  else ackOk(word, info);
}

// line is edited in place (cmdBuf for serial, bleBuf for Bluetooth).
static void handleCommand(char *line) {
  char *s = line;
  while (*s == ' ' || *s == '\t') s++;
  if (*s == '\0') return;                   // blank line: not a command

  // Command word: leading letters, digits and underscores. Only the word is lower-cased
  // for the config commands (SSIDs, passwords and URLs are case-sensitive). Their rest
  // of line is passed on untouched, trailing blanks included.
  char word[12];
  size_t wl = 0;
  while (s[wl] && (isalnum((unsigned char)s[wl]) || s[wl] == '_') && wl < sizeof(word) - 1) {
    word[wl] = (char)tolower((unsigned char)s[wl]);
    wl++;
  }
  word[wl] = '\0';
  if (cmdFromBle && !bleAllowedCommand(word)) {      // checked on the word, before any handler runs
    ackErr(wl > 0 ? word : "?", "not allowed over bluetooth");
    return;
  }
  if (wl > 0 && isConfigCommand(word) && (s[wl] == '\0' || s[wl] == ' ' || s[wl] == '\t' || s[wl] == '(')) {
    char *rest = s + wl;
    if (*rest == ' ' || *rest == '\t') rest++;          // exactly one separator
    handleConfigCommand(word, rest);
    return;
  }

  char *e = s + strlen(s);
  while (e > s && (e[-1] == ' ' || e[-1] == '\t')) *--e = '\0';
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
    if (strcmp(s, "sim") == 0) { cmdSim(s, args ? args : (char *)""); return; }
    if (strcmp(s, "help") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      ackOk(s, "help() status() diag() crash() cancel() prove(nonce) unbond() sim(spd) sim(lat,lon,spd) sim(off) selftest() "
               "config forget ssid <s> pass <p> token <hex> url <https> cloud on|off interval <10-3600>");
      return;
    }
    if (strcmp(s, "prove") == 0) {                     // prove(<nonce>): identity proof for the phone app
      char proof[65];
      const char *err = noArgs ? "usage: prove(<nonce>)" : cloudProve(args, proof, sizeof(proof));
      if (err) { ackErr(s, err); return; }
      ackOk(s);
      Line l;
      header(l, "proof");
      l.add(",\"proof\":\"%s\"", proof);
      l.end();
      l.send();
      return;
    }
    if (strcmp(s, "unbond") == 0) {                    // forget all bonded phones ("Forget device")
      if (!noArgs) { ackErr(s, "bad args"); return; }
      ackOk(s);
      bleUnbondAll();                                  // deferred until the ack has been sent
      return;
    }
    if (strcmp(s, "status") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      ackOk(s);
      Sample smp;
      takeSample(smp);
      printGps(smp, false);
      printDiag("request");
      return;
    }
    if (strcmp(s, "diag") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      ackOk(s);
      printDiag("request");
      return;
    }
    if (strcmp(s, "crash") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      ackOk(s);
      Sample smp;
      takeSample(smp);
      float sp = (smp.fix && smp.spdOk) ? smp.spd : NAN;
      fireCrash(SRC_SIM, sp, sp, NAN);
      return;
    }
    if (strcmp(s, "cancel") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      if (alertActive && millis() - crashMs < CRASH_CANCEL_MS) {
        ackOk(s);
        Line l;
        header(l, "event");
        l.add(",\"event\":\"crash_cancelled\",\"id\":%u", (unsigned)crashId);
        l.end();
        sendEvent(l);
        endAlert();
      } else {
        ackErr(s, "no active crash");
      }
      return;
    }
    if (strcmp(s, "selftest") == 0) {
      if (!noArgs) { ackErr(s, "bad args"); return; }
      if (!oledOk) { ackErr(s, "oled missing"); return; }
      ackOk(s);
      oledSelfTest();
      return;
    }
  }
  // Echo only the command word, never the arguments: a typo such as "tokn <hex>" or "pas <pw>"
  // would otherwise print the secret on USB and mirror it to the bonded phone. word is already
  // lower case and limited to [a-z0-9_], so it is JSON-safe.
  ackErr(wl > 0 ? word : "?", "unknown command");
}

// Non-blocking: consumes only what is already in the UART buffer.
static void pollSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      if (cmdOverflow) ackErr("?", "too long");
      else if (cmdLen > 0) { cmdBuf[cmdLen] = '\0'; handleCommand(cmdBuf); }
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

// Bluetooth: same line rules as pollSerial(), but fed from the queue the NimBLE host task fills.
// Also prints connect/disconnect status (only this core writes to Serial) and sends queued
// notification chunks.
static void pollBle() {
  uint8_t ev;
  while (blePopEvent(&ev)) {
    printStatus(ev == BLE_EVT_CONNECTED ? "ble_connected" : "ble_disconnected");
    bleLen = 0;                                      // a new link never continues an old line
    bleOverflow = false;
  }
  if (bleRxDropped()) bleOverflow = true;            // queue overflowed: the line is broken
  uint8_t u;
  while (blePopRx(&u)) {
    char c = (char)u;
    if (c == '\n') {
      if (bleOverflow) ackErr("?", "too long");
      else if (bleLen > 0) {
        bleBuf[bleLen] = '\0';
        cmdFromBle = true;
        handleCommand(bleBuf);
        cmdFromBle = false;
      }
      bleLen = 0;
      bleOverflow = false;
    } else if (c == '\r' || bleOverflow) {
      // ignore CR; discard the rest of an over-long line
    } else if (bleLen < CMD_MAX) {
      bleBuf[bleLen++] = c;
    } else {
      bleOverflow = true;
    }
  }
  blePump();
}

// Print status lines produced by the uploader task (only this core writes to Serial).
static void drainCloudStatus() {
  char text[24];
  int http;
  while (cloudPopStatus(text, sizeof(text), &http)) printStatus(text, http);
}

void setup() {
  Serial.begin(USB_BAUD);
  esp_log_level_set("*", ESP_LOG_NONE);          // keep library logs off the JSON stream
  gpsSerial.setRxBufferSize(1024);
  gpsSerial.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  oledInit();
  imuOk = imuInit();
  cloudBegin();
  bleBegin();
  printStatus("boot");
#if OLED_SELF_TEST
  oledSelfTest();
#endif
  printDiag("boot");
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
  pollBle();
  drainCloudStatus();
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
    printDiag("periodic");
    feedGps();
  }

  if (now - lastReportMs >= REPORT_INTERVAL_MS) {
    lastReportMs = now;
    if (noData && !simOn) {
      if (now - lastNoDataMs >= NO_DATA_TIMEOUT_MS) {
        lastNoDataMs = now;
        printStatus("no_gps_data");
      }
      Sample s;
      takeSample(s);
      updateOled(s, true);
    } else {
      reportGps();
    }
  }
  delay(1);                                      // let the idle task run
}
