#include "clip.h"
#include "cloud.h"
#include "config.h"
#include "out.h"
#include "recorder.h"
#include "storage.h"
#include <dirent.h>
#include <sys/stat.h>
#include <stdio.h>
#include <unistd.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>

#define CLIP_TASK_STACK   12288          // the TLS handshake for /device/clip-url runs on this stack
#define CLIP_TASK_CORE    0
#define CLIP_TASK_PRIO    1
#define CLIP_CHECK_MS     10000UL
#define CLIP_MAX_ITEMS    24
#define CLIP_MAX_MARKS    4
#define CLIP_BACKOFF_MIN  30000UL
#define CLIP_BACKOFF_MAX  600000UL
#define CLIP_NO_CRASH_TRIES 3            // "No matching crash." may only mean the event has not arrived yet
#define EVENTS_ROOT       SD_ROOT "/events"

namespace {

enum ClipState : uint8_t { CS_WAITING, CS_UPLOADING, CS_RETRY, CS_SAVED, CS_EXPIRED };

struct Item {
  bool used;
  ClipState state;
  uint8_t attempts;
  uint32_t boot, id, seq, bytes, offsetMs;
  uint32_t nextTry;                       // millis() before which no attempt is made
  char path[64];
  char storageId[48];
};

struct Mark {
  bool used;
  uint32_t boot, id, seq, offsetMs;
  uint16_t lineLen;
  char line[CLOUD_MSG_MAX + 1];
};

Item items[CLIP_MAX_ITEMS];
Mark marks[CLIP_MAX_MARKS];
SemaphoreHandle_t lock = NULL;
volatile bool kick = false;
bool scanned = false;

const char *stateName(ClipState s) {
  switch (s) {
    case CS_WAITING: return "waiting";
    case CS_UPLOADING: return "uploading";
    case CS_RETRY: return "retry";
    case CS_SAVED: return "saved";
    default: return "expired";
  }
}

// What the sidecar stores: uploading is never persisted (a reboot makes it waiting again).
const char *fileState(ClipState s) {
  return s == CS_UPLOADING ? "waiting" : stateName(s);
}

void lk() { xSemaphoreTake(lock, portMAX_DELAY); }
void ul() { xSemaphoreGive(lock); }

// ---- tiny JSON scanning (the sidecar is our own format) ----
bool getUint(const char *b, const char *key, uint32_t *out) {
  const char *p = strstr(b, key);
  if (!p) return false;
  p += strlen(key);
  if (*p < '0' || *p > '9') return false;
  uint32_t v = 0;
  while (*p >= '0' && *p <= '9' && v < 400000000UL) v = v * 10 + (uint32_t)(*p++ - '0');
  *out = v;
  return true;
}

// Value of "key":"value" with the usual escapes undone. key includes the quotes and the colon.
bool getStr(const char *b, const char *key, char *out, size_t n) {
  const char *p = strstr(b, key);
  if (!p) return false;
  p += strlen(key);
  if (*p != '"') return false;
  p++;
  size_t o = 0;
  while (*p && *p != '"' && o + 1 < n) {
    if (*p == '\\' && p[1]) {
      p++;
      if (*p == 'u' && strncmp(p, "u0026", 5) == 0) { out[o++] = '&'; p += 5; continue; }
      if (*p == 'u') { return false; }
      out[o++] = *p++;
      continue;
    }
    out[o++] = *p++;
  }
  if (*p != '"') return false;
  out[o] = '\0';
  return true;
}

// ---- sidecar ----
// {"seq":N,"offset_ms":N,"bytes":N,"path":"...","upload":{"state":"..","attempts":N,"storage_id":".."},"event":{...}}
void sidecarPath(const Item &it, char *out, size_t n) {
  snprintf(out, n, EVENTS_ROOT "/%lu_%lu/event.json", (unsigned long)it.boot, (unsigned long)it.id);
}

char *readAll(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  long sz = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (sz <= 0 || sz > 2048) { fclose(f); return NULL; }
  char *b = (char *)malloc((size_t)sz + 1);
  if (b && fread(b, 1, (size_t)sz, f) != (size_t)sz) { free(b); b = NULL; }
  fclose(f);
  if (b) { b[sz] = '\0'; if (len) *len = (size_t)sz; }
  return b;
}

void upload(const Item &it, char *out, size_t n) {
  snprintf(out, n, "\"upload\":{\"state\":\"%s\",\"attempts\":%u,\"storage_id\":\"%s\"}", fileState(it.state),
           (unsigned)it.attempts, it.storageId);
}

// Create the sidecar (event is the UNO line, may be NULL).
void writeSidecar(const Item &it, const char *event, size_t eventLen) {
  char path[96];
  sidecarPath(it, path, sizeof(path));
  FILE *f = fopen(path, "wb");
  if (!f) return;
  char up[160];
  upload(it, up, sizeof(up));
  fprintf(f, "{\"seq\":%lu,\"offset_ms\":%lu,\"bytes\":%lu,\"path\":\"%s\",%s", (unsigned long)it.seq,
          (unsigned long)it.offsetMs, (unsigned long)it.bytes, it.path, up);
  if (event && eventLen) {
    fputs(",\"event\":", f);
    fwrite(event, 1, eventLen, f);
  }
  fputs("}", f);
  fflush(f);
  fsync(fileno(f));
  fclose(f);
}

// Replace only the "upload" object of an existing sidecar.
void saveUploadState(const Item &it) {
  char path[96];
  sidecarPath(it, path, sizeof(path));
  size_t len = 0;
  char *b = readAll(path, &len);
  char *start = b ? strstr(b, "\"upload\":{") : NULL;
  char *end = start ? strchr(start, '}') : NULL;
  if (!end) {                                       // missing or damaged: write a fresh one without the event
    free(b);
    writeSidecar(it, NULL, 0);
    return;
  }
  char up[160];
  upload(it, up, sizeof(up));
  FILE *f = fopen(path, "wb");
  if (f) {
    fwrite(b, 1, (size_t)(start - b), f);
    fputs(up, f);
    fwrite(end + 1, 1, len - (size_t)(end + 1 - b), f);
    fflush(f);
    fsync(fileno(f));
    fclose(f);
  }
  free(b);
}

void announce(const Item &it, int http = 0) {
  const char *st = it.state == CS_RETRY ? "clip_failed" : NULL;
  char name[16];
  snprintf(name, sizeof(name), "clip_%s", stateName(it.state));
  if (!st) st = name;
  if (http) outStatus(st, ",\"boot\":%u,\"id\":%u,\"bytes\":%u,\"http\":%d", (unsigned)it.boot, (unsigned)it.id, (unsigned)it.bytes, http);
  else outStatus(st, ",\"boot\":%u,\"id\":%u,\"bytes\":%u", (unsigned)it.boot, (unsigned)it.id, (unsigned)it.bytes);
}

int findItem(uint32_t boot, uint32_t id) {
  for (int i = 0; i < CLIP_MAX_ITEMS; i++)
    if (items[i].used && items[i].boot == boot && items[i].id == id) return i;
  return -1;
}

// Free slot, else the oldest finished one. -1 if every slot holds work still to do.
int takeSlot() {
  for (int i = 0; i < CLIP_MAX_ITEMS; i++) if (!items[i].used) return i;
  int best = -1;
  for (int i = 0; i < CLIP_MAX_ITEMS; i++) {
    if (items[i].state == CS_SAVED || items[i].state == CS_EXPIRED) {
      if (best < 0 || items[i].seq < items[best].seq) best = i;
    }
  }
  return best;
}

// Read every /events/<boot>_<id>/event.json (once the card is up).
void rescan() {
  DIR *d = opendir(EVENTS_ROOT);
  if (!d) return;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    unsigned long boot, id;
    char tail;
    if (sscanf(e->d_name, "%lu_%lu%c", &boot, &id, &tail) != 2) continue;
    lk();
    bool have = findItem(boot, id) >= 0;
    ul();
    if (have) continue;
    Item it;
    memset(&it, 0, sizeof(it));
    it.used = true; it.boot = boot; it.id = id; it.state = CS_WAITING;
    char sc[96];
    sidecarPath(it, sc, sizeof(sc));
    size_t len = 0;
    char *b = readAll(sc, &len);
    if (b) {
      char *ev = strstr(b, "\"event\":");
      if (ev) *ev = '\0';                           // only look at our own keys
      getUint(b, "\"seq\":", &it.seq);
      getUint(b, "\"offset_ms\":", &it.offsetMs);
      getUint(b, "\"bytes\":", &it.bytes);
      getStr(b, "\"path\":", it.path, sizeof(it.path));
      char st[12] = "";
      getStr(b, "\"state\":", st, sizeof(st));
      uint32_t at = 0;
      getUint(b, "\"attempts\":", &at);
      it.attempts = at > 255 ? 255 : (uint8_t)at;
      getStr(b, "\"storage_id\":", it.storageId, sizeof(it.storageId));
      if (strcmp(st, "saved") == 0) it.state = CS_SAVED;
      else if (strcmp(st, "expired") == 0) it.state = CS_EXPIRED;
      else if (strcmp(st, "retry") == 0) it.state = CS_RETRY;
      free(b);
    }
    // Damaged or missing sidecar: the folder name still says which crash it is, and the video is
    // the .avi inside. Treat it as waiting.
    if (it.path[0] == '\0' || access(it.path, R_OK) != 0) {
      char dir[64];
      snprintf(dir, sizeof(dir), EVENTS_ROOT "/%s", e->d_name);
      DIR *s = opendir(dir);
      if (s) {
        struct dirent *f;
        while ((f = readdir(s)) != NULL) {
          size_t l = strlen(f->d_name);
          if (l > 4 && strcmp(f->d_name + l - 4, ".avi") == 0) {
            snprintf(it.path, sizeof(it.path), "%s/%s", dir, f->d_name);
            unsigned long sq = 0;
            if (it.seq == 0 && sscanf(f->d_name, "%lu", &sq) == 1) it.seq = (uint32_t)sq;
            break;
          }
        }
        closedir(s);
      }
    }
    struct stat st;
    if (it.path[0] && stat(it.path, &st) == 0) it.bytes = (uint32_t)st.st_size;
    else if (it.state != CS_SAVED && it.state != CS_EXPIRED) it.state = CS_EXPIRED;   // no video left
    lk();
    int slot = takeSlot();
    if (slot >= 0) items[slot] = it;
    ul();
    if (slot >= 0 && (it.state == CS_WAITING || it.state == CS_RETRY)) {
      Item shown = it;
      shown.state = CS_WAITING;
      announce(shown);
    }
  }
  closedir(d);
  kick = true;
}

// ---- upload ----
enum Res { R_SAVED, R_EXPIRED, R_RETRY, R_RETRY_FREE, R_DROP_STORAGE };

bool eventPending() { return cloudBusy(); }

Res classifyPost(int code, const char *resp, const Item &it, uint32_t *delayMs) {
  *delayMs = 0;
  if (code == 200 || code == 409) return R_SAVED;     // 409: the server already has a clip for this crash
  if (code == 429) { *delayMs = 30000; return R_RETRY_FREE; }
  if (code == 401 || code == 403) { *delayMs = 60000; return R_RETRY_FREE; }
  if (code == 400) {
    if (strstr(resp, "too old")) return R_EXPIRED;
    if (strstr(resp, "No matching crash")) return it.attempts + 1 >= CLIP_NO_CRASH_TRIES ? R_EXPIRED : R_RETRY;
    if (strstr(resp, "Upload not found") || strstr(resp, "No upload was started")) return R_DROP_STORAGE;
    return R_EXPIRED;                                  // too large, size mismatch, invalid body
  }
  return R_RETRY;                                      // network error, 5xx, anything else
}

void finish(int slot, Res r, int http, uint32_t delayMs, const char *storageId) {
  lk();
  Item &it = items[slot];
  uint32_t now = millis();
  if (storageId) strlcpy(it.storageId, storageId, sizeof(it.storageId));
  switch (r) {
    case R_SAVED: it.state = CS_SAVED; break;
    case R_EXPIRED: it.state = CS_EXPIRED; break;
    case R_DROP_STORAGE: it.state = CS_RETRY; it.storageId[0] = '\0'; it.nextTry = now + 15000; break;
    case R_RETRY_FREE: it.state = CS_RETRY; it.nextTry = now + (delayMs ? delayMs : CLIP_BACKOFF_MIN); break;
    default: {
      if (it.attempts < 255) it.attempts++;
      uint32_t d = CLIP_BACKOFF_MIN << (it.attempts > 6 ? 5 : (it.attempts ? it.attempts - 1 : 0));
      if (d > CLIP_BACKOFF_MAX) d = CLIP_BACKOFF_MAX;
      it.state = CS_RETRY;
      it.nextTry = now + d;
    }
  }
  Item copy = it;
  ul();
  saveUploadState(copy);
  announce(copy, (r == R_SAVED || r == R_EXPIRED) ? 0 : http);
}

void attempt(int slot) {
  Item it;
  lk();
  items[slot].state = CS_UPLOADING;
  it = items[slot];
  ul();
  announce(it);

  char *resp = (char *)malloc(448);
  char *url = (char *)malloc(352);
  char *body = (char *)malloc(200);
  if (!resp || !url || !body) {
    free(resp); free(url); free(body);
    finish(slot, R_RETRY_FREE, 0, 60000, NULL);
    return;
  }
  Res res = R_RETRY;
  int code = 0;
  uint32_t delayMs = 0;
  char newStorage[48] = "";
  bool haveStorage = it.storageId[0] != '\0';
  FILE *f = NULL;
  uint32_t size = 0;

  if (!cloudNetTake(3000)) { res = R_RETRY_FREE; delayMs = 10000; goto done; }

  struct stat st;
  if (stat(it.path, &st) != 0) { res = R_EXPIRED; cloudNetGive(); goto done; }      // the video is gone
  size = (uint32_t)st.st_size;

  if (!haveStorage) {
    // 1. ask for an upload URL
    int n = snprintf(body, 200, "{\"boot\":%lu,\"id\":%lu}", (unsigned long)it.boot, (unsigned long)it.id);
    code = cloudPostLocked("/device/clip-url", body, (size_t)n, resp, 448);
    if (code != 200) {
      res = classifyPost(code, resp, it, &delayMs);
      cloudNetGive();
      goto done;
    }
    if (!getStr(resp, "\"upload_url\":", url, 352)) { res = R_RETRY; cloudNetGive(); goto done; }
    // 2. send the file
    f = fopen(it.path, "rb");
    if (!f) { res = R_EXPIRED; cloudNetGive(); goto done; }
    code = cloudUploadFile(url, f, size, "video/x-msvideo", resp, 448, eventPending);
    fclose(f);
    if (code == -3) { res = R_RETRY_FREE; delayMs = 5000; cloudNetGive(); goto done; }   // an alert event goes first
    if (code != 200 || !getStr(resp, "\"storageId\":", newStorage, sizeof(newStorage))) {
      res = R_RETRY;
      cloudNetGive();
      goto done;
    }
    lk(); strlcpy(items[slot].storageId, newStorage, sizeof(items[slot].storageId)); ul();
    {
      Item tmp = it;
      strlcpy(tmp.storageId, newStorage, sizeof(tmp.storageId));
      tmp.state = CS_RETRY;
      saveUploadState(tmp);                              // so a reboot does not upload the file twice
    }
  } else {
    strlcpy(newStorage, it.storageId, sizeof(newStorage));
  }

  // 3. attach it to the crash
  {
    int n = snprintf(body, 200, "{\"boot\":%lu,\"id\":%lu,\"storage_id\":\"%s\",\"bytes\":%lu,\"seq\":%lu,\"offset_ms\":%lu}",
                     (unsigned long)it.boot, (unsigned long)it.id, newStorage, (unsigned long)size,
                     (unsigned long)it.seq, (unsigned long)it.offsetMs);
    code = cloudPostLocked("/device/clip", body, (size_t)n, resp, 448);
    cloudNetGive();
    res = classifyPost(code, resp, it, &delayMs);
  }

done:
  finish(slot, res, code, delayMs, res == R_SAVED ? newStorage : NULL);
  free(resp); free(url); free(body);
}

void clipTask(void *) {
  uint32_t lastCheck = 0;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(1000));
    if (!scanned && storageMounted()) { rescan(); scanned = true; }
    uint32_t now = millis();
    if (!kick && now - lastCheck < CLIP_CHECK_MS) continue;
    lastCheck = now;
    kick = false;
    if (!cloudOnline() || cloudBusy()) continue;
    int pick = -1;
    lk();
    for (int i = 0; i < CLIP_MAX_ITEMS; i++) {
      if (!items[i].used) continue;
      if (items[i].state != CS_WAITING && items[i].state != CS_RETRY) continue;
      if (items[i].nextTry != 0 && (int32_t)(now - items[i].nextTry) < 0) continue;
      if (pick < 0 || items[i].seq < items[pick].seq) pick = i;
    }
    ul();
    if (pick >= 0) {
      attempt(pick);
      kick = true;                                       // look for the next one without waiting
    }
  }
}

}  // namespace

void clipBegin() {
  lock = xSemaphoreCreateMutex();
  memset(items, 0, sizeof(items));
  memset(marks, 0, sizeof(marks));
  xTaskCreatePinnedToCore(clipTask, "clip", CLIP_TASK_STACK, NULL, CLIP_TASK_PRIO, NULL, CLIP_TASK_CORE);
}

void clipOnEvent(const char *line, size_t len) {
  if (!lock || len == 0 || len > CLOUD_MSG_MAX) return;
  if (!strstr(line, "\"event\":\"crash\"")) return;       // a cancel keeps the clip: nothing to do
  uint32_t id = 0, boot = 0;
  if (!getUint(line, "\"id\":", &id)) return;
  getUint(line, "\"boot\":", &boot);                       // old UNO firmware has none: 0
  lk();
  bool dup = findItem(boot, id) >= 0;
  int slot = -1;
  for (int i = 0; i < CLIP_MAX_MARKS; i++) {
    if (marks[i].used && marks[i].boot == boot && marks[i].id == id) dup = true;
    if (!marks[i].used && slot < 0) slot = i;
  }
  if (!dup) {
    if (slot < 0) slot = 0;                                // all busy: the oldest mark is replaced
    Mark &m = marks[slot];
    m.used = true; m.boot = boot; m.id = id;
    m.seq = recorderCurrentSeq();
    m.offsetMs = recorderSegmentElapsedMs();
    m.lineLen = (uint16_t)len;
    memcpy(m.line, line, len);
    m.line[len] = '\0';
  }
  ul();
  if (!dup) outStatus("clip_marked", ",\"boot\":%u,\"id\":%u", (unsigned)boot, (unsigned)id);
}

void clipOnSegmentClosed(uint32_t seq) {
  if (!lock) return;
  Mark local[CLIP_MAX_MARKS];
  int n = 0;
  lk();
  for (int i = 0; i < CLIP_MAX_MARKS; i++) {
    if (marks[i].used && marks[i].seq == seq) {
      local[n++] = marks[i];
      marks[i].used = false;
    }
  }
  ul();
  if (n == 0) return;

  char src[48], movedTo[64] = "";
  storageSeqPath(seq, src, sizeof(src));
  for (int i = 0; i < n; i++) {
    Mark &m = local[i];
    char dir[64];
    snprintf(dir, sizeof(dir), EVENTS_ROOT "/%lu_%lu", (unsigned long)m.boot, (unsigned long)m.id);
    mkdir(dir, 0777);
    Item it;
    memset(&it, 0, sizeof(it));
    it.used = true; it.boot = m.boot; it.id = m.id; it.seq = seq; it.offsetMs = m.offsetMs; it.state = CS_WAITING;
    if (i == 0) {                                          // the first crash gets the file (instant rename)
      snprintf(movedTo, sizeof(movedTo), "%s/%06lu.avi", dir, (unsigned long)seq);
      if (rename(src, movedTo) != 0) { movedTo[0] = '\0'; }
    }
    // Further crashes in the same segment point at the same file.
    strlcpy(it.path, movedTo, sizeof(it.path));
    struct stat st;
    if (it.path[0] && stat(it.path, &st) == 0) it.bytes = (uint32_t)st.st_size;
    if (it.path[0] == '\0') {
      outStatus("clip_failed", ",\"boot\":%u,\"id\":%u,\"error\":\"move failed\"", (unsigned)m.boot, (unsigned)m.id);
      continue;
    }
    writeSidecar(it, m.line, m.lineLen);
    lk();
    int slot = takeSlot();
    if (slot >= 0) items[slot] = it;
    ul();
    announce(it);
  }
  kick = true;
}

int clipCount() {
  int c = 0;
  lk();
  for (int i = 0; i < CLIP_MAX_ITEMS; i++) if (items[i].used) c++;
  ul();
  return c;
}

bool clipGet(int index, ClipView *out) {
  bool ok = false;
  lk();
  int seen = 0;
  for (int i = 0; i < CLIP_MAX_ITEMS; i++) {
    if (!items[i].used) continue;
    if (seen++ == index) {
      out->boot = items[i].boot; out->id = items[i].id; out->bytes = items[i].bytes;
      out->attempts = items[i].attempts; out->state = stateName(items[i].state);
      ok = true;
      break;
    }
  }
  ul();
  return ok;
}

int clipPending() {
  int c = 0;
  lk();
  for (int i = 0; i < CLIP_MAX_ITEMS; i++)
    if (items[i].used && items[i].state != CS_SAVED && items[i].state != CS_EXPIRED) c++;
  ul();
  return c;
}

const char *clipClear(const char *name) {
  unsigned long boot, id;
  char tail;
  if (sscanf(name, "%lu_%lu%c", &boot, &id, &tail) != 2) return "usage: events clear <boot>_<id>";
  lk();
  int i = findItem(boot, id);
  if (i >= 0 && items[i].state == CS_UPLOADING) { ul(); return "upload in progress"; }
  if (i >= 0) items[i].used = false;
  ul();
  char dir[64];
  snprintf(dir, sizeof(dir), EVENTS_ROOT "/%lu_%lu", boot, id);
  for (int pass = 0; pass < 3; pass++) if (storageRemoveTree(dir)) return NULL;
  return i >= 0 ? NULL : "no such event";
}
