#include "link.h"
#include "clip.h"
#include "out.h"
#include <HardwareSerial.h>

#if PIN_UNO_RX == 13
static HardwareSerial unoSerial(2);
static LineReader unoReader;
#endif

namespace {
bool up = false;
uint32_t lastLineMs = 0;
uint32_t lines = 0, bad = 0;

struct {
  bool valid, cancelled, hasBoot;
  uint32_t id, boot, ms;
} crash = {false, false, false, 0, 0, 0};

// value of an unsigned integer key like "\"id\":", false when absent
bool findUint(const char *line, const char *key, uint32_t *out) {
  const char *p = strstr(line, key);
  if (!p) return false;
  p += strlen(key);
  if (*p < '0' || *p > '9') return false;
  uint32_t v = 0;
  while (*p >= '0' && *p <= '9' && v < 100000000UL) v = v * 10 + (uint32_t)(*p++ - '0');
  *out = v;
  return true;
}
}  // namespace

void linkBegin() {
#if PIN_UNO_RX == 13
  unoSerial.setRxBufferSize(1024);
  unoSerial.begin(UNO_BAUD, SERIAL_8N1, 13, -1);          // RX only: the CAM never talks to the UNO
#endif
}

bool linkIsUnoLine(const char *line) {
  return line[0] == '{' && strstr(line, "\"device\":\"SafeRide-UNO\"") != NULL;
}

void linkHandleLine(char *line, size_t n) {
  while (n > 0 && (line[n - 1] == '\r' || line[n - 1] == ' ')) n--;
  line[n] = '\0';
  // A line counts only if it looks complete: { ... } with a "type".
  if (n < 8 || line[0] != '{' || line[n - 1] != '}' || !strstr(line, "\"type\":\"")) { bad++; return; }
  lines++;
  lastLineMs = millis() ? millis() : 1;
  if (!up) { up = true; outStatus("uno_link_ok"); }

  bool isGps = strstr(line, "\"type\":\"gps\"") != NULL;
  bool isEvent = strstr(line, "\"type\":\"event\"") != NULL;

  line[n] = '\n';
  bleSendLine(line, n + 1);                                // every UNO line goes to the phone
  line[n] = '\0';

  if (isGps) {
    cloudSubmitTelemetry(line, n);
  } else if (isEvent) {
    uint32_t id = 0, boot = 0;
    bool hasId = findUint(line, "\"id\":", &id);
    bool hasBoot = findUint(line, "\"boot\":", &boot);
    bool isCrash = strstr(line, "\"event\":\"crash\"") != NULL;
    bool isCancel = strstr(line, "\"event\":\"crash_cancelled\"") != NULL;
    if (!cloudSubmitEvent(line, n)) outStatus("event_queue_full");
    if (isCrash && hasId) {
      crash.valid = true; crash.cancelled = false; crash.id = id; crash.hasBoot = hasBoot; crash.boot = boot;
      crash.ms = millis();
      clipOnEvent(line, n);
    } else if (isCancel && hasId) {
      if (crash.valid && crash.id == id) crash.cancelled = true;
      clipOnEvent(line, n);
    }
  }
  // status / diag / ack: phone only
}

void linkPoll() {
#if PIN_UNO_RX == 13
  while (unoSerial.available() > 0) {
    if (unoReader.feed((char)unoSerial.read())) linkHandleLine(unoReader.buf, unoReader.len);
  }
  if (unoReader.dropped) { bad += unoReader.dropped; unoReader.dropped = 0; }
#endif
  if (up && millis() - lastLineMs > UNO_LINK_TIMEOUT_MS) {
    up = false;
    outStatus("uno_link_lost");
  }
}

bool linkOk() { return up; }
uint32_t linkLines() { return lines; }
uint32_t linkBad() { return bad; }

bool linkCancellable(uint32_t *id, bool *hasBoot, uint32_t *boot) {
  if (!crash.valid || crash.cancelled || millis() - crash.ms >= CRASH_CANCEL_MS) return false;
  *id = crash.id; *hasBoot = crash.hasBoot; *boot = crash.boot;
  return true;
}

void linkMarkCancelled() { crash.cancelled = true; }
