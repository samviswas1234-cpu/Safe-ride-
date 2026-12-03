/*
  SAFERIDE — Arduino UNO + NEO-6M GPS + I2C OLED
  Serial output: newline-delimited JSON at 115200 baud.
  
  Libraries to install in Arduino IDE:
    1. TinyGPSPlus by Mikal Hart
    2. U8g2 by olikraus

  Wiring:
    GPS TX  -> UNO D2
    GPS GND -> UNO GND
    OLED SDA -> UNO A4
    OLED SCL -> UNO A5
    OLED GND -> UNO GND

  IMPORTANT:
    The photo confirms an OLED module, but does not prove its controller.
    This sketch defaults to the common 128x64 SSD1306 I2C OLED.
    If the screen stays blank, change OLED_DRIVER below to 1 for SH1106.
    Verify the module voltage markings before powering it.
*/
#include <SoftwareSerial.h>
#include <TinyGPSPlus.h>
#include <Wire.h>
#include <U8g2lib.h>

// 0 = SSD1306 128x64 (default); 1 = SH1106 128x64
#define OLED_DRIVER 0

#if OLED_DRIVER == 0
U8G2_SSD1306_128X64_NONAME_F_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#else
U8G2_SH1106_128X64_NONAME_F_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#endif

const uint8_t GPS_RX_PIN = 2; // GPS module TX connects here
const uint8_t GPS_TX_PIN = 3; // Not needed for one-way GPS reading
const uint32_t GPS_BAUD = 9600;
const uint32_t USB_BAUD = 115200;

SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;
unsigned long lastTelemetry = 0;
unsigned long lastDisplay = 0;

void drawStatus(bool fix) {
  if (millis() - lastDisplay < 500) return;
  lastDisplay = millis();
  display.clearBuffer();
  display.setFont(u8g2_font_6x12_tf);
  display.drawStr(0, 11, "SAFERIDE GPS");
  display.drawHLine(0, 15, 128);
  if (fix) {
    char line[24];
    dtostrf(gps.location.lat(), 0, 5, line);
    display.drawStr(0, 29, "LAT:");
    display.drawStr(30, 29, line);
    dtostrf(gps.location.lng(), 0, 5, line);
    display.drawStr(0, 42, "LON:");
    display.drawStr(30, 42, line);
    display.drawStr(0, 57, "GPS FIX: VALID");
  } else {
    display.drawStr(0, 32, "Searching GPS...");
    char sats[20];
    snprintf(sats, sizeof(sats), "Satellites: %lu",
             gps.satellites.isValid() ? gps.satellites.value() : 0UL);
    display.drawStr(0, 49, sats);
  }
  display.sendBuffer();
}

void sendTelemetry(bool fix) {
  Serial.print(F("{\"device\":\"SafeRide-UNO\",\"firmware\":\"1.1.0\",\"type\":\"gps\",\"fix\":"));
  Serial.print(fix ? F("true") : F("false"));
  if (fix) {
    Serial.print(F(",\"lat\":"));
    Serial.print(gps.location.lat(), 6);
    Serial.print(F(",\"lon\":"));
    Serial.print(gps.location.lng(), 6);
    Serial.print(F(",\"speed_kmph\":"));
    Serial.print(gps.speed.kmph(), 2);
  }
  Serial.print(F(",\"satellites\":"));
  Serial.print(gps.satellites.isValid() ? gps.satellites.value() : 0);
  Serial.print(F(",\"age_ms\":"));
  Serial.print(gps.location.isValid() ? gps.location.age() : 99999UL);
  Serial.println(F("}"));
}

void setup() {
  Serial.begin(USB_BAUD);
  gpsSerial.begin(GPS_BAUD);
  Wire.begin();
  display.begin();
  display.setContrast(180);
  display.clearBuffer();
  display.setFont(u8g2_font_6x12_tf);
  display.drawStr(0, 20, "SAFERIDE STARTING");
  display.drawStr(0, 40, "GPS initialising...");
  display.sendBuffer();
  delay(250);
  Serial.println(F("{\"device\":\"SafeRide-UNO\",\"type\":\"status\",\"message\":\"boot\"}"));
}

void loop() {
  while (gpsSerial.available()) {
    gps.encode(gpsSerial.read());
  }

  const bool recentFix =
      gps.location.isValid() && gps.location.age() < 10000UL;

  drawStatus(recentFix);

  if (millis() - lastTelemetry >= 1000UL) {
    lastTelemetry = millis();
    sendTelemetry(recentFix);
  }
}
