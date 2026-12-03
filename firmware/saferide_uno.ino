/*
  SafeRide Arduino UNO + NEO-6M + SSD1306 OLED
  GPS wiring: module TX -> UNO D2, module GND -> UNO GND.
  OLED wiring (UNO I2C): SDA -> A4, SCL -> A5, GND -> GND.
  Check the voltage requirements printed on your exact modules before powering.
  Libraries: TinyGPSPlus, Adafruit GFX, Adafruit SSD1306.
  Serial protocol: newline-delimited JSON at 115200 baud.
*/
#include <SoftwareSerial.h>
#include <TinyGPSPlus.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

static const uint8_t GPS_RX_PIN = 2; // Connect GPS TX here
static const uint8_t GPS_TX_PIN = 3; // Not required for one-way GPS reading
static const uint32_t GPS_BAUD = 9600;
static const uint32_t USB_BAUD = 115200;
static const uint8_t OLED_WIDTH = 128;
static const uint8_t OLED_HEIGHT = 64;
static const int8_t OLED_RESET = -1;
static const uint8_t OLED_ADDRESS = 0x3C;

SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;
Adafruit_SSD1306 display(OLED_WIDTH, OLED_HEIGHT, &Wire, OLED_RESET);
bool oledReady = false;
unsigned long lastTelemetry = 0;
unsigned long lastDisplay = 0;

void updateDisplay(bool hasFix) {
  if (!oledReady || millis() - lastDisplay < 500) return;
  lastDisplay = millis();
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.println(F("SAFERIDE GPS"));
  display.println(F("----------------"));
  if (hasFix) {
    display.print(F("LAT: ")); display.println(gps.location.lat(), 5);
    display.print(F("LON: ")); display.println(gps.location.lng(), 5);
    display.print(F("SAT: ")); display.println(gps.satellites.value());
    display.print(F("SPD: ")); display.print(gps.speed.kmph(), 1); display.println(F(" km/h"));
  } else {
    display.println(F("Searching GPS..."));
    display.print(F("Satellites: "));
    if (gps.satellites.isValid()) display.println(gps.satellites.value());
    else display.println(F("--"));
  }
  display.display();
}

void emitTelemetry(bool hasFix) {
  Serial.print(F("{\"device\":\"SafeRide-UNO\",\"firmware\":\"1.0.0\",\"type\":\"gps\",\"fix\":"));
  Serial.print(hasFix ? F("true") : F("false"));
  if (hasFix) {
    Serial.print(F(",\"lat\":")); Serial.print(gps.location.lat(), 6);
    Serial.print(F(",\"lon\":")); Serial.print(gps.location.lng(), 6);
    Serial.print(F(",\"speed_kmph\":")); Serial.print(gps.speed.kmph(), 2);
  }
  Serial.print(F(",\"satellites\":"));
  if (gps.satellites.isValid()) Serial.print(gps.satellites.value());
  else Serial.print(F("0"));
  Serial.print(F(",\"age_ms\":"));
  if (gps.location.isValid()) Serial.print(gps.location.age());
  else Serial.print(F("99999"));
  Serial.println(F("}"));
}

void setup() {
  Serial.begin(USB_BAUD);
  gpsSerial.begin(GPS_BAUD);
  Wire.begin();
  oledReady = display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDRESS);
  if (oledReady) {
    display.clearDisplay();
    display.setTextColor(SSD1306_WHITE);
    display.setTextSize(1);
    display.setCursor(0, 0);
    display.println(F("SAFERIDE STARTING"));
    display.display();
  }
  delay(300);
  Serial.println(F("{\"device\":\"SafeRide-UNO\",\"type\":\"status\",\"message\":\"boot\"}"));
}

void loop() {
  while (gpsSerial.available()) gps.encode(gpsSerial.read());
  const bool recentFix = gps.location.isValid() && gps.location.age() < 10000;
  updateDisplay(recentFix);
  if (millis() - lastTelemetry >= 1000) {
    lastTelemetry = millis();
    emitTelemetry(recentFix);
  }
}
