/*
  SafeRide ESP32-CAM firmware 0.2.0
  AI-Thinker ESP32-CAM (OV2640, 4 MB PSRAM, microSD, BLE + Wi-Fi). It records 30 s MJPEG AVI
  segments to the SD card from the moment it powers up, listens to the UNO's JSON lines (GPS and
  crash events), forwards them to the phone over Bluetooth LE (Nordic UART Service) and, when the
  rider's phone hotspot is on, to the Convex backend. The segment recording at the moment of a
  crash is kept in /events and uploaded.

  PROTOTYPE - NOT A CERTIFIED SAFETY DEVICE.

  Tasks (see README.md):
    core 1  recTask   prio 5  camera -> AVI segments on the SD card        (recorder.cpp)
    core 1  loop()    prio 1  UNO line reader, BLE pump, USB commands, status output
    core 0  cloudTask prio 2  Wi-Fi, TLS, telemetry mailbox, ordered event queue, health (cloud.cpp)
    core 0  clipTask  prio 1  crash clip upload                              (clip.cpp)
    core 0  NimBLE host and Wi-Fi stacks

  Wiring: UNO D1 (TX) through a level shifter or 1k/2k divider to PIN_UNO_RX (config.h): GPIO3
  (U0R, default) or GPIO13. Common ground. SD card in 1-bit mode. Needs a 5 V supply of 2 A or more.

  Libraries: NimBLE-Arduino 2.x. Everything else ships with the ESP32 Arduino core 4.x.
  Build: board "AI Thinker ESP32-CAM", partition scheme "Huge APP (3MB No OTA/1MB SPIFFS)", PSRAM on.
*/

#include <esp_heap_caps.h>
#include <esp_log.h>
#include <esp_system.h>
#include "config.h"
#include "out.h"
#include "ble.h"
#include "cloud.h"
#include "clip.h"
#include "link.h"
#include "recorder.h"
#include "storage.h"

#define CMD_MAX 200

static LineReader usbReader;       // USB commands (and the UNO lines too when PIN_UNO_RX == 3)

static char bleBuf[CMD_MAX + 1];   // BLE command line accumulator, separate from the USB one
static uint16_t bleLen = 0;
static bool bleOverflow = false;
static bool bleConn = false;
static bool cmdFromBle = false;    // set only while handleCommand() runs a line that came over BLE

static uint32_t lastDiagMs = 0;

// ------------------------------------------------------------------ output ---
static const char *resetName() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_EXT: return "external";
    default: return "unknown";
  }
}

static void printDiag(const char *event) {
  RecInfo r = recorderInfo();
  CloudStats cs;
  cloudGetStats(cs);
  Line l;
  outHeader(l, "diag");
  l.add(",\"event\":\"%s\",\"cam\":\"%s\",\"sd\":\"%s\",\"sd_free_mb\":%u,\"events_mb\":%u,\"rec\":\"%s\",\"uno_link\":%s",
        event, r.camOk ? "ok" : "error", sdStateName(r.sd), (unsigned)r.sdFreeMb, (unsigned)r.eventsMb,
        r.recOn ? "on" : "off", linkOk() ? "true" : "false");
  l.add(",\"heap_int\":%u,\"heap_blk\":%u,\"psram_free\":%u", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
        (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL), (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
  l.add(",\"wifi\":\"%s\",\"rssi\":", cs.wifi);
  if (cs.hasRssi) l.add("%d", cs.rssi);
  else l.add("null");
  l.add(",\"cloud\":\"%s\",\"ble\":\"%s\",\"uploads_ok\":%u,\"uploads_failed\":%u,\"last_http\":", cs.cloud,
        bleConn ? "connected" : "advertising", (unsigned)cs.uploadsOk, (unsigned)cs.uploadsFailed);
  if (cs.hasHttp) l.add("%d", cs.lastHttp);
  else l.add("null");
  l.add(",\"clips\":%d,\"segments\":%u,\"uptime_s\":%lu", clipPending(), (unsigned)r.segments, millis() / 1000UL);
  l.end();
  l.send();
}

static void printConfig() {
  CloudInfo ci;
  cloudGetInfo(ci);
  Line l;
  outHeader(l, "config");
  l.add(",\"ssid\":\"");
  l.esc(ci.ssid);
  l.add("\",\"url\":\"");
  l.esc(ci.url);
  l.add("\",\"interval\":%u,\"cloud\":\"%s\",\"token_set\":%s,\"pass_set\":%s", (unsigned)ci.interval,
        ci.enabled ? "on" : "off", ci.tokenSet ? "true" : "false", ci.passSet ? "true" : "false");
  l.end();
  l.send();
}

static void printClips() {
  ClipView v;
  for (int i = 0; clipGet(i, &v); i++) {
    Line l;
    outHeader(l, "status");
    l.add(",\"status\":\"clip_%s\",\"boot\":%u,\"id\":%u,\"bytes\":%u,\"attempts\":%u", v.state, (unsigned)v.boot,
          (unsigned)v.id, (unsigned)v.bytes, (unsigned)v.attempts);
    l.end();
    l.send();
  }
}

// ---------------------------------------------------------------- commands ---
static bool isConfigCommand(const char *w) {
  static const char *const names[] = {"ssid", "pass", "token", "url", "cloud", "interval", "config", "forget",
                                      "clips", "events", "pair"};
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    if (strcmp(w, names[i]) == 0) return true;
  }
  return false;
}

// word is lower case; rest is the raw remainder of the line (secrets are never echoed).
static void handleConfigCommand(const char *word, char *rest) {
  // Trim blanks for everything except ssid/pass, which may legitimately start or end with one.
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
      outAckOk(word, strcmp(word, "forget") == 0 ? "cloud settings erased" : NULL);
      if (strcmp(word, "config") == 0) printConfig();
      return;
    }
  } else if (strcmp(word, "clips") == 0) {
    if (rest[0] != '\0' && strcmp(rest, "()") != 0) { outAckErr(word, "bad args"); return; }
    outAckOk(word);
    printClips();
    return;
  } else if (strcmp(word, "events") == 0) {
    if (rest[0] == '\0' || strcmp(rest, "()") == 0) {
      outAckOk(word);
      printClips();
      return;
    }
    if (strncmp(rest, "clear", 5) == 0 && (rest[5] == ' ' || rest[5] == '\t')) {
      char *name = rest + 5;
      while (*name == ' ' || *name == '\t') name++;
      err = clipClear(name);
    } else {
      err = "usage: events | events clear <boot>_<id>";
    }
  } else if (strcmp(word, "pair") == 0) {
    if (rest[0] != '\0' && strcmp(rest, "()") != 0) err = "bad args";
    else {
      bleOpenPairingWindow();
      info = "pairing window open for 120 s";
    }
  }
  if (err) outAckErr(word, err);
  else outAckOk(word, info);
}

// line is edited in place (usbReader.buf for serial, bleBuf for Bluetooth).
static void handleCommand(char *line) {
  char *s = line;
  while (*s == ' ' || *s == '\t') s++;
  if (*s == '\0') return;                   // blank line: not a command

  // Command word: leading letters, digits and underscores. Only the word is lower-cased for the
  // config commands (SSIDs, passwords and URLs are case-sensitive).
  char word[12];
  size_t wl = 0;
  while (s[wl] && (isalnum((unsigned char)s[wl]) || s[wl] == '_') && wl < sizeof(word) - 1) {
    word[wl] = (char)tolower((unsigned char)s[wl]);
    wl++;
  }
  word[wl] = '\0';
  if (cmdFromBle && !bleAllowedCommand(word)) {      // checked on the word, before any handler runs
    outAckErr(wl > 0 ? word : "?", "not allowed over bluetooth");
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

  const bool noArgs = (args == NULL || *args == '\0');
  if (!malformed) {
    if (strcmp(s, "help") == 0) {
      if (!noArgs) { outAckErr(s, "bad args"); return; }
      outAckOk(s, "help() status() diag() cancel() prove(nonce) unbond() crash() [UNO only] "
                  "config forget ssid <s> pass <p> token <hex> url <https> cloud on|off interval <10-3600> "
                  "clips events events clear <boot>_<id> pair");
      return;
    }
    if (strcmp(s, "prove") == 0) {                     // prove(<nonce>): identity proof for the phone app
      char proof[65];
      const char *err = noArgs ? "usage: prove(<nonce>)" : cloudProve(args, proof, sizeof(proof));
      if (err) { outAckErr(s, err); return; }
      outAckOk(s);
      Line l;
      outHeader(l, "proof");
      l.add(",\"proof\":\"%s\"", proof);
      l.end();
      l.send();
      return;
    }
    if (strcmp(s, "unbond") == 0) {                    // forget all bonded phones ("Forget device")
      if (!noArgs) { outAckErr(s, "bad args"); return; }
      outAckOk(s);
      bleUnbondAll();                                  // deferred until the ack has been sent
      return;
    }
    if (strcmp(s, "status") == 0 || strcmp(s, "diag") == 0) {
      if (!noArgs) { outAckErr(s, "bad args"); return; }
      outAckOk(s);
      printDiag("request");
      return;
    }
    if (strcmp(s, "crash") == 0) {
      // A simulated crash has to start on the UNO (USB) so it follows the real event path.
      if (!noArgs) { outAckErr(s, "bad args"); return; }
      outAckErr(s, "crash() runs on the UNO");
      return;
    }
    if (strcmp(s, "cancel") == 0) {
      if (!noArgs) { outAckErr(s, "bad args"); return; }
      uint32_t id = 0, boot = 0;
      bool hasBoot = false;
      if (linkCancellable(&id, &hasBoot, &boot)) {
        outAckOk(s);
        linkMarkCancelled();
        Line l;
        outHeader(l, "event");
        l.add(",\"event\":\"crash_cancelled\",\"id\":%u", (unsigned)id);
        if (hasBoot) l.add(",\"boot\":%u", (unsigned)boot);
        l.end();
        l.send();
        if (!cloudSubmitEvent(l.b, l.n)) outStatus("event_queue_full");
      } else {
        outAckErr(s, "no active crash");
      }
      return;
    }
    if (strcmp(s, "sim") == 0 || strcmp(s, "selftest") == 0) {
      outAckErr(s, "not supported on the CAM");
      return;
    }
  }
  // Echo only the command word, never the arguments: a typo such as "tokn <hex>" or "pas <pw>"
  // would otherwise print the secret on USB and mirror it to the bonded phone. word is lower case
  // and limited to [a-z0-9_], so it is JSON-safe.
  outAckErr(wl > 0 ? word : "?", "unknown command");
}

// ------------------------------------------------------------------ inputs ---
// USB lines. With PIN_UNO_RX == 3 the UNO's lines arrive here too: a line that starts with '{' and
// names SafeRide-UNO is a UNO line, anything else is a command.
static void pollUsb() {
  while (Serial.available() > 0) {
    if (!usbReader.feed((char)Serial.read())) continue;
    char *line = usbReader.buf;
#if PIN_UNO_RX == 3
    if (linkIsUnoLine(line)) { linkHandleLine(line, usbReader.len); continue; }
#endif
    // Commands never start with '{' and never carry a "type": that is a torn or foreign JSON line.
    if (line[0] == '{' || strstr(line, "\"type\":\"") != NULL) continue;
    handleCommand(line);
  }
  if (usbReader.dropped) {
    usbReader.dropped = 0;
    outAckErr("?", "too long");
  }
}

// Bluetooth: same line rules, fed from the queue the NimBLE host task fills. Also prints
// connect/disconnect status and sends queued notification chunks.
static void pollBle() {
  uint8_t ev;
  while (blePopEvent(&ev)) {
    bleConn = (ev == BLE_EVT_CONNECTED);
    outStatus(bleConn ? "ble_connected" : "ble_disconnected");
    bleLen = 0;                                      // a new link never continues an old line
    bleOverflow = false;
  }
  if (bleRxDropped()) bleOverflow = true;            // queue overflowed: the line is broken
  uint8_t u;
  while (blePopRx(&u)) {
    char c = (char)u;
    if (c == '\n') {
      if (bleOverflow) outAckErr("?", "too long");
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

// Status lines produced by the cloud task (only this task writes to Serial).
static void drainCloudStatus() {
  char text[24];
  int http;
  while (cloudPopStatus(text, sizeof(text), &http)) {
    if (http > 0) outStatus(text, ",\"http\":%d", http);
    else outStatus(text);
  }
}

// POST /device/health: every 60 s and whenever camera, card or UNO link changes state.
static void healthTick(uint32_t now) {
  static bool first = true, pCam = false, pUno = false;
  static SdState pSd = SD_MISSING;
  static uint32_t last = 0;
  if (!cloudActive()) return;
  RecInfo r = recorderInfo();
  bool uno = linkOk();
  bool changed = first || r.camOk != pCam || r.sd != pSd || uno != pUno;
  if (!changed && now - last < HEALTH_INTERVAL_MS) return;
  first = false; pCam = r.camOk; pSd = r.sd; pUno = uno; last = now;
  Line l;
  l.add("{\"type\":\"health\",\"cam\":\"%s\",\"sd\":\"%s\",\"sd_free_mb\":%u,\"last_segment_ago_s\":", r.camOk ? "ok" : "error",
        sdStateName(r.sd), (unsigned)r.sdFreeMb);
  if (r.lastClosedMs) l.add("%lu", (unsigned long)((now - r.lastClosedMs) / 1000UL));
  else l.add("null");
  l.add(",\"uno_link\":%s,\"fw\":\"" FW_VERSION "\"}", uno ? "true" : "false");
  cloudSubmitHealth(l.b, l.n);
}

void setup() {
  Serial.setRxBufferSize(2048);                  // the UNO lines share this port when PIN_UNO_RX == 3
  Serial.setTxBufferSize(1024);
  Serial.begin(USB_BAUD);
  esp_log_level_set("*", ESP_LOG_NONE);          // keep library logs off the JSON stream
  outBegin();
  outStatus("boot", ",\"reset\":\"%s\",\"uno_rx\":%d", resetName(), PIN_UNO_RX);
  outDrain();

  recorderBegin();                               // camera + SD + recording task: nothing below can delay it
  linkBegin();
  cloudBegin();
  clipBegin();
  bleBegin();
  outDrain();
  printDiag("boot");
  lastDiagMs = millis();
}

void loop() {
  pollUsb();
  linkPoll();
  pollBle();
  drainCloudStatus();
  outDrain();
  uint32_t now = millis();
  healthTick(now);
  if (now - lastDiagMs >= DIAG_INTERVAL_MS) {
    lastDiagMs = now;
    printDiag("periodic");
  }
  delay(2);                                      // let the idle task run
}
