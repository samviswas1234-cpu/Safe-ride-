/*
  SafeRide stationary GPS demo
  Hardware: Arduino UNO + NEO-6M GPS breakout.
  GPS TX -> Arduino D2 (SoftwareSerial RX)
  GPS GND -> Arduino GND
  GPS VCC -> only the voltage supported by YOUR breakout board.
  Leave GPS RX disconnected.
  USB serial -> laptop running bridge.py
  Use as a stationary tabletop demo only; not on a moving motorcycle.
*/
#include <SoftwareSerial.h>
#include <TinyGPSPlus.h>

static const uint8_t GPS_RX_PIN = 2; // connect NEO-6M TX here
static const uint8_t GPS_TX_PIN = 3; // leave disconnected
static const uint32_t GPS_BAUD = 9600;
static const uint32_t USB_BAUD = 115200;

SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;

unsigned long lastOutput = 0;

void setup() {
  Serial.begin(USB_BAUD);
  gpsSerial.begin(GPS_BAUD);
  Serial.println(F("{\"status\":\"saferide_gps_bridge_ready\"}"));
}

void loop() {
  while (gpsSerial.available()) {
    gps.encode(gpsSerial.read());
  }

  if (millis() - lastOutput >= 2000) {
    lastOutput = millis();

    if (gps.location.isValid() && gps.location.age() < 5000) {
      Serial.print(F("{\"latitude\":"));
      Serial.print(gps.location.lat(), 6);
      Serial.print(F(",\"longitude\":"));
      Serial.print(gps.location.lng(), 6);
      Serial.print(F(",\"accuracy_m\":"));
      if (gps.hdop.isValid()) {
        Serial.print(gps.hdop.hdop() * 5.0, 1); // rough demo estimate, not certified accuracy
      } else {
        Serial.print(F("null"));
      }
      Serial.println(F("}"));
    } else {
      Serial.println(F("{\"status\":\"waiting_for_gps_fix\"}"));
    }
  }
}
