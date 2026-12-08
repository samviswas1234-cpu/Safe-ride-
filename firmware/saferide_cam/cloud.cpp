#include "cloud.h"

#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <mbedtls/md.h>
#include <time.h>
#include <esp_heap_caps.h>

#include "certs.h"

#define CLOUD_TASK_STACK        12288
#define CLOUD_TASK_CORE         0
#define EVENT_QUEUE_DEPTH       8
#define HEALTH_MIN_GAP_MS       10500UL     // the server accepts one health report per 10 s
#define STATUS_QUEUE_DEPTH      8
#define HTTP_TIMEOUT_MS         5000
#define TELEMETRY_MAX_AGE_MS    5000UL      // older than this when it would be sent: dropped
#define EVENT_GIVE_UP_MS        600000UL    // 10 minutes of retries, then the event is dropped
#define AUTH_BACKOFF_MS         60000UL
#define BACKOFF_MIN_MS          2000UL
#define BACKOFF_MAX_MS          60000UL
#define WIFI_RETRY_MIN_MS       10000UL
#define WIFI_RETRY_MAX_MS       60000UL
#define DROP_STATUS_EVERY_MS    60000UL     // rate limit for telemetry "upload_dropped" lines
#define MIN_VALID_EPOCH         1700000000L // TLS needs a real clock; wait for NTP

namespace {

struct Cfg {
  char ssid[CLOUD_SSID_MAX + 1];
  char pass[CLOUD_PASS_MAX + 1];
  char token[CLOUD_TOKEN_LEN + 1];
  char url[CLOUD_URL_MAX + 1];
  uint16_t interval;
  bool enabled;
};

struct Msg {              // telemetry slot and event queue item
  uint16_t len;
  uint32_t ms;            // millis() when handed over
  char buf[CLOUD_MSG_MAX];
};

struct StatusMsg {
  char text[24];
  int16_t http;
};

Cfg cfg;                               // guarded by cfgLock
volatile uint32_t cfgGen = 1;          // bumped on every change; the task re-reads on change
SemaphoreHandle_t cfgLock = NULL;
Preferences prefs;
QueueHandle_t telemQ = NULL, eventQ = NULL, statusQ = NULL, healthQ = NULL;
SemaphoreHandle_t netLock = NULL;      // one network user at a time (cloud task or clip task)
volatile uint32_t statAuthUntil = 0;   // millis() until which uploads pause after a 401/403 (0 = no pause)

volatile uint32_t statOk = 0, statFailed = 0;
volatile int statHttp = 0;
volatile bool statHasHttp = false;
volatile int statRssi = 0;
volatile bool statHasRssi = false;
volatile uint8_t statWifi = 0;         // 0 off, 1 connecting, 2 connected, 3 no ssid yet
volatile uint8_t statCloud = 1;        // 1 ready, 2 auth_failed, 3 error

inline uint32_t minu(uint32_t a, uint32_t b) { return a < b ? a : b; }
inline bool complete(const Cfg &c) { return c.token[0] && c.url[0]; }   // the ssid may come later (BLE)
inline bool activeCfg(const Cfg &c) { return c.enabled && complete(c); }

void lockCfg() { xSemaphoreTake(cfgLock, portMAX_DELAY); }
void unlockCfg() { xSemaphoreGive(cfgLock); }
void bumpGen() { cfgGen = cfgGen + 1; }

void pushStatus(const char *text, int http = 0) {
  StatusMsg m;
  strncpy(m.text, text, sizeof(m.text) - 1);
  m.text[sizeof(m.text) - 1] = '\0';
  m.http = (int16_t)http;
  xQueueSend(statusQ, &m, 0);          // full: the message is lost, nothing blocks
}

// ----------------------------------------------------------------- HTTP ---
enum Outcome { OUT_OK, OUT_DROP, OUT_AUTH, OUT_RETRY };

Outcome classify(int code) {
  if (code == 200) return OUT_OK;
  if (code == 400 || code == 413) return OUT_DROP;
  if (code == 401 || code == 403) return OUT_AUTH;
  return OUT_RETRY;                    // network error, 429, 5xx, anything unexpected
}

WiFiClientSecure *tlsClient = NULL;
HTTPClient *http = NULL;

// POST body to <url><path>. Returns the HTTP status, or a negative HTTPClient error.
// The token goes only into the Authorization header; it is never printed.
int postOnce(const Cfg &c, const char *path, const char *body, size_t len, char *resp, size_t respSize) {
  String url(c.url);
  url += path;
  if (resp && respSize) resp[0] = '\0';
  if (!http->begin(*tlsClient, url)) return -1;
  http->addHeader("Content-Type", "application/json");
  String auth("Bearer ");
  auth += c.token;
  http->addHeader("Authorization", auth);
  int code = http->POST((uint8_t *)body, len);
  if (code > 0) {
    int sz = http->getSize();          // drain a small reply so the connection can be reused
    if (sz >= 0 && sz <= 1024) {
      String r = http->getString();
      if (resp && respSize) {
        strncpy(resp, r.c_str(), respSize - 1);
        resp[respSize - 1] = '\0';
      }
    }
  }
  http->end();
  if (code < 0) tlsClient->stop();     // next attempt reconnects from scratch
  return code;
}

// One retry right away when a reused connection turned out to be dead (code < 0).
int post(const Cfg &c, const char *path, const char *body, size_t len, char *resp = NULL, size_t respSize = 0) {
  bool reused = tlsClient->connected();
  int code = postOnce(c, path, body, len, resp, respSize);
  if (code < 0 && reused) code = postOnce(c, path, body, len, resp, respSize);
  return code;
}

void recordResult(int code, Outcome o) {
  if (code > 0) { statHttp = code; statHasHttp = true; }
  if (o == OUT_OK) { statOk = statOk + 1; statCloud = 1; }
  else {
    statFailed = statFailed + 1;
    statCloud = (o == OUT_AUTH) ? 2 : 3;
  }
}

// -------------------------------------------------------------- the task ---
void cloudTask(void *) {
  static WiFiClientSecure client;
  static HTTPClient httpClient;
  tlsClient = &client;
  http = &httpClient;
  client.setCACert(CONVEX_ROOT_CA_BUNDLE);       // roots only; never setInsecure()
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);     // seconds
  httpClient.setReuse(true);
  httpClient.setTimeout(HTTP_TIMEOUT_MS);
  httpClient.setConnectTimeout(HTTP_TIMEOUT_MS);
  httpClient.setUserAgent("SafeRide-CAM");

  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);

  Cfg c;
  memset(&c, 0, sizeof(c));
  uint32_t seenGen = 0;
  bool wifiOn = false, wasConnected = false;
  uint32_t wifiTryMs = 0, wifiRetryMs = WIFI_RETRY_MIN_MS;
  uint32_t evBackoff = BACKOFF_MIN_MS, evNextTry = 0, nextTelem = 0, nextHealth = 0;
  uint32_t lastRssiMs = 0, lastDropStatusMs = 0;
  bool haveDropStatus = false;
  Msg *m = new Msg;                              // heap, not the task stack

  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(50));
    uint32_t now = millis();

    if (cfgGen != seenGen) {                     // configuration changed: restart cleanly
      lockCfg();
      c = cfg;
      seenGen = cfgGen;
      unlockCfg();
      client.stop();
      wasConnected = false;
      wifiRetryMs = WIFI_RETRY_MIN_MS;
      statAuthUntil = 0; evNextTry = 0; evBackoff = BACKOFF_MIN_MS; nextTelem = 0; nextHealth = 0;
      statCloud = 1;
      if (activeCfg(c) && !c.ssid[0]) {            // token + url but no hotspot handed over yet
        if (wifiOn) { WiFi.disconnect(true); WiFi.mode(WIFI_OFF); wifiOn = false; }
        pushStatus("wifi_no_ssid");
      } else if (activeCfg(c)) {
        if (!wifiOn) { WiFi.mode(WIFI_STA); wifiOn = true; }
        WiFi.disconnect(false);
        WiFi.begin(c.ssid, c.pass[0] ? c.pass : NULL);
        wifiTryMs = now;
      } else if (wifiOn) {
        WiFi.disconnect(true);
        WiFi.mode(WIFI_OFF);
        wifiOn = false;
      }
    }

    if (!activeCfg(c)) { statWifi = 0; continue; }
    if (!c.ssid[0]) { statWifi = 3; continue; }       // waits for the phone to send ssid + pass

    // ---- Wi-Fi: non-blocking connect with backoff, reconnect on drop ----
    bool conn = (WiFi.status() == WL_CONNECTED);
    if (conn) {
      if (!wasConnected) {
        wasConnected = true;
        wifiRetryMs = WIFI_RETRY_MIN_MS;
        configTime(0, 0, "pool.ntp.org", "time.google.com");
        pushStatus("wifi_connected");
      }
      if (now - lastRssiMs >= 1000) {
        lastRssiMs = now;
        statRssi = WiFi.RSSI();
        statHasRssi = true;
      }
      statWifi = 2;
    } else {
      statWifi = 1;
      statHasRssi = false;
      if (wasConnected) {
        wasConnected = false;
        client.stop();
        wifiTryMs = now;
        pushStatus("wifi_lost");
      }
      if (now - wifiTryMs >= wifiRetryMs) {
        wifiTryMs = now;
        wifiRetryMs = minu(wifiRetryMs * 2, WIFI_RETRY_MAX_MS);
        WiFi.disconnect(false);
        WiFi.begin(c.ssid, c.pass[0] ? c.pass : NULL);
      }
      continue;
    }

    if (time(nullptr) < MIN_VALID_EPOCH) continue;   // wait for NTP: TLS needs the date
    if (statAuthUntil != 0 && (int32_t)(now - statAuthUntil) < 0) continue;   // backing off after 401/403
    if (xSemaphoreTake(netLock, 0) != pdTRUE) continue;   // the clip task is using the connection

    // ---- events first, strictly in order ----
    bool didWork = false;
    if (xQueuePeek(eventQ, m, 0) == pdTRUE) {
      didWork = true;
      if ((int32_t)(now - evNextTry) >= 0) {
        if ((uint32_t)(now - m->ms) > EVENT_GIVE_UP_MS) {
          xQueueReceive(eventQ, m, 0);
          pushStatus("event_expired");
        } else {
          int code = post(c, "/device/event", m->buf, m->len);
          Outcome o = classify(code);
          recordResult(code, o);
          if (o == OUT_OK) {
            xQueueReceive(eventQ, m, 0);
            evBackoff = BACKOFF_MIN_MS;
            evNextTry = 0;
          } else if (o == OUT_DROP) {
            xQueueReceive(eventQ, m, 0);
            pushStatus("upload_dropped", code);
          } else if (o == OUT_AUTH) {
            pushStatus("auth_failed", code);
            statAuthUntil = millis() + AUTH_BACKOFF_MS; if (statAuthUntil == 0) statAuthUntil = 1;
          } else {
            evNextTry = millis() + evBackoff;
            evBackoff = minu(evBackoff * 2, BACKOFF_MAX_MS);
          }
        }
      }
    }

    // ---- telemetry: newest line only, never retried ----
    if (!didWork && (int32_t)(now - nextTelem) >= 0 && xQueueReceive(telemQ, m, 0) == pdTRUE) {
      if ((uint32_t)(now - m->ms) > TELEMETRY_MAX_AGE_MS) {
        // too old to be a capture time: drop it and wait for a fresh line
      } else {
        int code = post(c, "/device/telemetry", m->buf, m->len);
        Outcome o = classify(code);
        recordResult(code, o);
        nextTelem = millis() + (uint32_t)c.interval * 1000UL;
        if (o == OUT_DROP) {
          if (!haveDropStatus || millis() - lastDropStatusMs >= DROP_STATUS_EVERY_MS) {
            haveDropStatus = true;
            lastDropStatusMs = millis();
            pushStatus("upload_dropped", code);
          }
        } else if (o == OUT_AUTH) {
          pushStatus("auth_failed", code);
          statAuthUntil = millis() + AUTH_BACKOFF_MS; if (statAuthUntil == 0) statAuthUntil = 1;
        }
      }
    } else if (!didWork && (int32_t)(now - nextHealth) >= 0 && xQueueReceive(healthQ, m, 0) == pdTRUE) {
      // ---- health report: newest only, never retried (the next one follows within a minute) ----
      int code = post(c, "/device/health", m->buf, m->len);
      Outcome o = classify(code);
      recordResult(code, o);
      nextHealth = millis() + HEALTH_MIN_GAP_MS;
      if (o == OUT_AUTH) {
        pushStatus("auth_failed", code);
        statAuthUntil = millis() + AUTH_BACKOFF_MS; if (statAuthUntil == 0) statAuthUntil = 1;
      }
    }
    xSemaphoreGive(netLock);
  }
}

void loadPrefs() {
  prefs.begin("saferide", true);
  prefs.getString("ssid", cfg.ssid, sizeof(cfg.ssid));
  prefs.getString("pass", cfg.pass, sizeof(cfg.pass));
  prefs.getString("token", cfg.token, sizeof(cfg.token));
  prefs.getString("url", cfg.url, sizeof(cfg.url));
  cfg.interval = prefs.getUShort("ivl", CLOUD_INTERVAL_DEFAULT);
  cfg.enabled = prefs.getBool("cloud", false);
  prefs.end();
  if (cfg.interval < CLOUD_INTERVAL_MIN || cfg.interval > CLOUD_INTERVAL_MAX) cfg.interval = CLOUD_INTERVAL_DEFAULT;
}

void saveString(const char *key, const char *value) {
  prefs.begin("saferide", false);
  prefs.putString(key, value);
  prefs.end();
}

}  // namespace

// ------------------------------------------------------------- public API ---
void cloudBegin() {
  cfgLock = xSemaphoreCreateMutex();
  telemQ = xQueueCreate(1, sizeof(Msg));
  eventQ = xQueueCreate(EVENT_QUEUE_DEPTH, sizeof(Msg));
  healthQ = xQueueCreate(1, sizeof(Msg));
  netLock = xSemaphoreCreateMutex();
  statusQ = xQueueCreate(STATUS_QUEUE_DEPTH, sizeof(StatusMsg));
  memset(&cfg, 0, sizeof(cfg));
  cfg.interval = CLOUD_INTERVAL_DEFAULT;
  loadPrefs();
  xTaskCreatePinnedToCore(cloudTask, "cloud", CLOUD_TASK_STACK, NULL, 2, NULL, CLOUD_TASK_CORE);
}

const char *cloudSetSsid(const char *ssid) {
  size_t n = strlen(ssid);
  if (n == 0) return "ssid empty";
  if (n > CLOUD_SSID_MAX) return "ssid too long";
  saveString("ssid", ssid);
  lockCfg(); strcpy(cfg.ssid, ssid); unlockCfg();
  bumpGen();
  return NULL;
}

const char *cloudSetPass(const char *pass) {
  if (strlen(pass) > CLOUD_PASS_MAX) return "pass too long";
  saveString("pass", pass);
  lockCfg(); strcpy(cfg.pass, pass); unlockCfg();
  bumpGen();
  return NULL;
}

const char *cloudSetToken(const char *token) {
  if (strlen(token) != CLOUD_TOKEN_LEN) return "token must be 64 lowercase hex characters";
  for (size_t i = 0; i < CLOUD_TOKEN_LEN; i++) {
    char ch = token[i];
    if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return "token must be 64 lowercase hex characters";
  }
  saveString("token", token);
  lockCfg(); strcpy(cfg.token, token); unlockCfg();
  bumpGen();
  return NULL;
}

const char *cloudSetUrl(const char *url) {
  char buf[CLOUD_URL_MAX + 2];
  size_t n = strlen(url);
  if (strncmp(url, "https://", 8) != 0) return "url must start with https://";
  if (n > CLOUD_URL_MAX + 1) return "url too long";
  memcpy(buf, url, n + 1);
  while (n > 8 && buf[n - 1] == '/') buf[--n] = '\0';
  if (n <= 8) return "url has no host";
  if (n > CLOUD_URL_MAX) return "url too long";
  for (size_t i = 0; i < n; i++) {
    unsigned char ch = (unsigned char)buf[i];
    if (ch <= ' ' || ch == '"' || ch == '\\' || ch >= 0x7f) return "url has invalid characters";
  }
  saveString("url", buf);
  lockCfg(); strcpy(cfg.url, buf); unlockCfg();
  bumpGen();
  return NULL;
}

const char *cloudSetEnabled(bool on) {
  if (on) {
    lockCfg(); bool ok = complete(cfg); unlockCfg();
    if (!ok) return "set token and url first";
  }
  prefs.begin("saferide", false);
  prefs.putBool("cloud", on);
  prefs.end();
  lockCfg(); cfg.enabled = on; unlockCfg();
  bumpGen();
  return NULL;
}

const char *cloudSetInterval(long seconds) {
  if (seconds < CLOUD_INTERVAL_MIN || seconds > CLOUD_INTERVAL_MAX) return "interval must be 10..3600";
  prefs.begin("saferide", false);
  prefs.putUShort("ivl", (uint16_t)seconds);
  prefs.end();
  lockCfg(); cfg.interval = (uint16_t)seconds; unlockCfg();
  bumpGen();
  return NULL;
}

void cloudForget() {
  prefs.begin("saferide", false);
  prefs.clear();
  prefs.end();
  lockCfg();
  memset(&cfg, 0, sizeof(cfg));
  cfg.interval = CLOUD_INTERVAL_DEFAULT;
  unlockCfg();
  xQueueReset(telemQ);
  xQueueReset(eventQ);
  xQueueReset(healthQ);
  bumpGen();
}

static void toHex(const uint8_t *in, size_t n, char *out) {
  static const char digits[] = "0123456789abcdef";
  for (size_t i = 0; i < n; i++) {
    out[2 * i] = digits[in[i] >> 4];
    out[2 * i + 1] = digits[in[i] & 15];
  }
  out[2 * n] = '\0';
}

const char *cloudProve(const char *nonce, char *out, size_t outSize) {
  if (outSize < 65) return "buffer too small";
  size_t n = strlen(nonce);
  if (n < 8 || n > 64) return "nonce must be 8..64 hex characters";
  for (size_t i = 0; i < n; i++) {
    char ch = nonce[i];
    if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return "nonce must be 8..64 hex characters";
  }
  char token[CLOUD_TOKEN_LEN + 1];
  lockCfg();
  memcpy(token, cfg.token, sizeof(token));
  unlockCfg();
  if (token[0] == '\0') return "no token set";

  // The backend keeps only SHA-256(token), so that hex string is the shared key.
  const mbedtls_md_info_t *md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  uint8_t digest[32], mac[32];
  char key[65];
  bool ok = md != NULL && mbedtls_md(md, (const uint8_t *)token, CLOUD_TOKEN_LEN, digest) == 0;
  if (ok) {
    toHex(digest, sizeof(digest), key);
    // HMAC-SHA256 by hand (RFC 2104) on the plain mbedtls_md_* hash API. mbedtls 4 (ESP32 core
    // 4.0.0) dropped mbedtls_md_hmac*(). The 64-byte key is exactly the SHA-256 block size, so it
    // is used as is (no key hashing or padding).
    uint8_t pad[64];
    mbedtls_md_context_t ctx;
    mbedtls_md_init(&ctx);
    ok = mbedtls_md_setup(&ctx, md, 0) == 0;
    for (int i = 0; i < 64; i++) pad[i] = (uint8_t)key[i] ^ 0x36;
    ok = ok && mbedtls_md_starts(&ctx) == 0 && mbedtls_md_update(&ctx, pad, 64) == 0 &&
         mbedtls_md_update(&ctx, (const uint8_t *)nonce, n) == 0 && mbedtls_md_finish(&ctx, digest) == 0;
    for (int i = 0; i < 64; i++) pad[i] = (uint8_t)key[i] ^ 0x5c;
    ok = ok && mbedtls_md_starts(&ctx) == 0 && mbedtls_md_update(&ctx, pad, 64) == 0 &&
         mbedtls_md_update(&ctx, digest, 32) == 0 && mbedtls_md_finish(&ctx, mac) == 0;
    mbedtls_md_free(&ctx);
    memset(pad, 0, sizeof(pad));
  }
  memset(token, 0, sizeof(token));
  memset(key, 0, sizeof(key));
  memset(digest, 0, sizeof(digest));
  if (!ok) return "crypto failed";
  toHex(mac, sizeof(mac), out);
  return NULL;
}

void cloudGetInfo(CloudInfo &out) {
  lockCfg();
  strcpy(out.ssid, cfg.ssid);
  strcpy(out.url, cfg.url);
  out.interval = cfg.interval;
  out.enabled = cfg.enabled;
  out.tokenSet = cfg.token[0] != '\0';
  out.passSet = cfg.pass[0] != '\0';
  out.complete = complete(cfg);
  unlockCfg();
}

bool cloudActive() {
  lockCfg(); bool a = activeCfg(cfg); unlockCfg();
  return a;
}

void cloudGetStats(CloudStats &out) {
  bool active = cloudActive();
  uint8_t w = active ? statWifi : 0;
  out.wifi = (w == 2) ? "connected" : (w == 1 ? "connecting" : (w == 3 ? "no_ssid" : "off"));
  out.hasRssi = (w == 2) && statHasRssi;
  out.rssi = statRssi;
  uint8_t cs = statCloud;
  out.cloud = !active ? "off" : (cs == 2 ? "auth_failed" : (cs == 3 ? "error" : "ready"));
  out.uploadsOk = statOk;
  out.uploadsFailed = statFailed;
  out.hasHttp = statHasHttp;
  out.lastHttp = statHttp;
}

void cloudSubmitTelemetry(const char *line, size_t len) {
  if (len == 0 || len > CLOUD_MSG_MAX || !cloudActive()) return;
  Msg *m = new Msg;
  m->len = (uint16_t)len;
  m->ms = millis();
  memcpy(m->buf, line, len);
  xQueueOverwrite(telemQ, m);          // newest wins; old telemetry is never queued
  delete m;
}

bool cloudSubmitEvent(const char *line, size_t len) {
  if (len == 0 || len > CLOUD_MSG_MAX || !cloudActive()) return true;   // nothing to upload
  Msg *m = new Msg;
  m->len = (uint16_t)len;
  m->ms = millis();
  memcpy(m->buf, line, len);
  bool ok = xQueueSend(eventQ, m, 0) == pdTRUE;
  delete m;
  return ok;
}

bool cloudPopStatus(char *text, size_t textSize, int *http) {
  StatusMsg m;
  if (xQueueReceive(statusQ, &m, 0) != pdTRUE) return false;
  strncpy(text, m.text, textSize - 1);
  text[textSize - 1] = '\0';
  *http = m.http;
  return true;
}

void cloudSubmitHealth(const char *line, size_t len) {
  if (len == 0 || len > CLOUD_MSG_MAX || !cloudActive()) return;
  Msg *m = new Msg;
  m->len = (uint16_t)len;
  m->ms = millis();
  memcpy(m->buf, line, len);
  xQueueOverwrite(healthQ, m);         // newest wins
  delete m;
}

// ------------------------------------------------------- for the clip task ---
bool cloudAuthPaused() {
  uint32_t u = statAuthUntil;
  return u != 0 && (int32_t)(millis() - u) < 0;
}

bool cloudOnline() {
  return cloudActive() && statWifi == 2 && time(nullptr) >= MIN_VALID_EPOCH && !cloudAuthPaused();
}

bool cloudBusy() {
  return eventQ != NULL && uxQueueMessagesWaiting(eventQ) > 0;
}

bool cloudNetTake(uint32_t timeoutMs) {
  return netLock != NULL && xSemaphoreTake(netLock, pdMS_TO_TICKS(timeoutMs)) == pdTRUE;
}

void cloudNetGive() {
  if (netLock) xSemaphoreGive(netLock);
}

int cloudPostLocked(const char *path, const char *body, size_t len, char *resp, size_t respSize) {
  if (!tlsClient || !http) return -1;
  Cfg c;
  lockCfg(); c = cfg; unlockCfg();
  if (!activeCfg(c)) return -1;
  int code = post(c, path, body, len, resp, respSize);
  memset(&c, 0, sizeof(c));            // the token must not linger on the stack
  recordResult(code, classify(code));
  if (code == 401 || code == 403) { statAuthUntil = millis() + AUTH_BACKOFF_MS; if (statAuthUntil == 0) statAuthUntil = 1; }
  return code;
}

int cloudUploadFile(const char *url, FILE *f, size_t size, const char *contentType, char *resp, size_t respSize,
                    bool (*abortCheck)()) {
  if (!tlsClient || !f) return -1;
  if (resp && respSize) resp[0] = '\0';
  if (strncmp(url, "https://", 8) != 0) return -10;
  const char *h = url + 8;
  const char *slash = strchr(h, '/');
  size_t hl = slash ? (size_t)(slash - h) : strlen(h);
  char host[96];
  if (hl == 0 || hl >= sizeof(host)) return -10;
  memcpy(host, h, hl);
  host[hl] = '\0';
  const char *path = slash ? slash : "/";

  tlsClient->stop();                   // one TLS session at a time: drop the convex.site one first
  tlsClient->setTimeout(30);
  if (!tlsClient->connect(host, 443)) { tlsClient->stop(); return -1; }

  char hdr[640];
  int hn = snprintf(hdr, sizeof(hdr),
                    "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: %s\r\nContent-Length: %lu\r\nConnection: close\r\n\r\n",
                    path, host, contentType, (unsigned long)size);
  if (hn <= 0 || hn >= (int)sizeof(hdr)) { tlsClient->stop(); return -10; }

  uint8_t *chunk = (uint8_t *)heap_caps_malloc(4096, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (!chunk) { tlsClient->stop(); return -2; }
  int result = 0;
  size_t sent = 0;
  bool ok = tlsClient->write((const uint8_t *)hdr, hn) == (size_t)hn;
  while (ok && sent < size) {
    if (abortCheck && abortCheck()) { result = -3; ok = false; break; }
    size_t want = size - sent < 4096 ? size - sent : 4096;
    size_t got = fread(chunk, 1, want, f);
    if (got != want) { ok = false; break; }
    size_t off = 0;
    uint32_t deadline = millis() + 30000;
    while (off < got && millis() < deadline) {
      size_t w = tlsClient->write(chunk + off, got - off);
      if (w == 0) delay(5);
      off += w;
    }
    if (off < got) { ok = false; break; }
    sent += got;
  }
  heap_caps_free(chunk);
  if (!ok) {
    tlsClient->stop();
    return result ? result : -2;
  }

  // ---- reply: status line, headers, body ----
  String line = tlsClient->readStringUntil('\n');
  if (line.length() < 12) { tlsClient->stop(); return -4; }
  int code = atoi(line.c_str() + 9);
  long clen = -1;
  uint32_t deadline = millis() + 20000;
  while (millis() < deadline) {
    line = tlsClient->readStringUntil('\n');
    if (line.length() <= 1) break;                                  // blank line: end of headers
    if (strncasecmp(line.c_str(), "content-length:", 15) == 0) clen = atol(line.c_str() + 15);
  }
  size_t got = 0;
  while ((clen < 0 || (long)got < clen) && millis() < deadline) {
    if (tlsClient->available()) {
      int ch = tlsClient->read();
      if (ch < 0) break;
      if (resp && got + 1 < respSize) resp[got] = (char)ch;
      got++;
    } else if (!tlsClient->connected()) {
      break;
    } else {
      delay(5);
    }
  }
  if (resp && respSize) resp[got < respSize ? got : respSize - 1] = '\0';
  tlsClient->stop();
  recordResult(code, classify(code));
  return code;
}
