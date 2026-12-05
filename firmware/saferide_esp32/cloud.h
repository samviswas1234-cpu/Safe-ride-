// Cloud uploader for the SafeRide ESP32 firmware: configuration in NVS, Wi-Fi, and a
// FreeRTOS task (core 0) that POSTs to the Convex HTTP endpoints. The Arduino loop (core 1)
// only hands lines over; it never waits for the network.
#pragma once
#include <Arduino.h>

#define CLOUD_MSG_MAX          480    // longest line handed over (device lines are < 480 bytes)
#define CLOUD_INTERVAL_MIN     10
#define CLOUD_INTERVAL_MAX     3600
#define CLOUD_INTERVAL_DEFAULT 30
#define CLOUD_SSID_MAX         32
#define CLOUD_PASS_MAX         63
#define CLOUD_URL_MAX          95
#define CLOUD_TOKEN_LEN        64

// What `config` reports. Never contains the password or the token.
struct CloudInfo {
  char ssid[CLOUD_SSID_MAX + 1];
  char url[CLOUD_URL_MAX + 1];
  uint16_t interval;
  bool enabled;
  bool tokenSet;
  bool passSet;
  bool complete;     // ssid, token and url all set
};

// What `diag` reports.
struct CloudStats {
  const char *wifi;  // "off" | "connecting" | "connected"
  bool hasRssi;
  int rssi;
  const char *cloud; // "off" | "ready" | "auth_failed" | "error"
  uint32_t uploadsOk;
  uint32_t uploadsFailed;
  bool hasHttp;
  int lastHttp;
};

// Load the saved configuration and start the uploader task. Call once from setup().
void cloudBegin();

// Setters save to NVS and return NULL on success, else a short error text.
// Values are never echoed anywhere.
const char *cloudSetSsid(const char *ssid);
const char *cloudSetPass(const char *pass);     // "" = open network
const char *cloudSetToken(const char *token);   // 64 lowercase hex characters
const char *cloudSetUrl(const char *url);       // https://..., trailing slash removed
const char *cloudSetEnabled(bool on);           // on requires ssid + token + url
const char *cloudSetInterval(long seconds);     // 10..3600
void cloudForget();                             // erase everything, disconnect

// Proof that this device holds the upload token, for the phone's Bluetooth link check
// (devices.verifyLink on the backend). Writes 64 lowercase hex characters to out (outSize >= 65):
// HMAC-SHA256 of the nonce, keyed with the hex SHA-256 of the token. The token itself never
// leaves the device. Returns NULL on success, else a short error text.
const char *cloudProve(const char *nonce, char *out, size_t outSize);

void cloudGetInfo(CloudInfo &out);
void cloudGetStats(CloudStats &out);
bool cloudActive();                             // enabled and fully configured

// Hand-off from the main loop. Both copy the line and return immediately.
// Telemetry: one slot, newest wins. Events: ordered queue, false if it is full.
void cloudSubmitTelemetry(const char *line, size_t len);
bool cloudSubmitEvent(const char *line, size_t len);

// Status messages produced by the task, for the main loop to print (so only one
// core ever writes to the serial port). Returns false when none are waiting.
bool cloudPopStatus(char *text, size_t textSize, int *http);
