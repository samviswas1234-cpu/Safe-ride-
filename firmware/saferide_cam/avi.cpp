// File layout (all little endian), 224 header bytes then the frames:
//    0 "RIFF" size "AVI "
//   12 LIST size "hdrl"
//   24   "avih" 56   microsec/frame, max bytes/s, 0, flags 0x10, frames, 0, streams 1, bufsize, w, h
//   88   LIST size "strl"
//  100     "strh" 56  "vids" "MJPG" ... scale, rate, start, length, bufsize, quality, 0, rcFrame
//  164     "strf" 40  BITMAPINFOHEADER, compression "MJPG"
//  212 LIST size "movi"        (the "movi" tag is at 220, idx1 offsets count from there)
//  224 "00dc" size jpeg [pad]  ... then "idx1" 16 bytes per frame
// While a segment is open the RIFF size and movi size are 0: that is the "unfinished" mark that the
// boot repair looks for.
#include "avi.h"
#include "config.h"
#include <stdio.h>
#include <unistd.h>
#include <esp_heap_caps.h>

#define AVI_HDR_SIZE   224
#define AVI_MOVI_TAG   220
#define WBUF_SIZE      32768
#define DEFAULT_FPS    10
#define MAX_JPEG       400000UL

namespace {

struct IdxEntry { uint32_t off, size; };

uint8_t *wbuf = NULL;           // internal RAM: the SD host cannot DMA from PSRAM
IdxEntry *idx = NULL;           // PSRAM
size_t wlen = 0;
FILE *fp = NULL;
uint32_t frames = 0, pos = 0, moviBytes = 0, maxChunk = 0, startMs = 0;

void p32(uint8_t *p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
void p16(uint8_t *p, uint16_t v) { p[0] = v; p[1] = v >> 8; }
void tag(uint8_t *p, const char *s) { memcpy(p, s, 4); }

// Fill the 224 header bytes. riffSize/moviList = 0 while the segment is open.
void buildHeader(uint8_t *h, uint32_t nFrames, uint32_t riffSize, uint32_t moviList, uint32_t usPerFrame,
                 uint32_t rate1000, uint32_t maxBytes) {
  memset(h, 0, AVI_HDR_SIZE);
  tag(h + 0, "RIFF");  p32(h + 4, riffSize);  tag(h + 8, "AVI ");
  tag(h + 12, "LIST"); p32(h + 16, 4 + 64 + 124); tag(h + 20, "hdrl");
  tag(h + 24, "avih"); p32(h + 28, 56);
  p32(h + 32, usPerFrame);
  p32(h + 36, (uint32_t)(((uint64_t)maxBytes * rate1000) / 1000));
  p32(h + 44, 0x10);                 // AVIF_HASINDEX
  p32(h + 48, nFrames);
  p32(h + 56, 1);                    // one stream
  p32(h + 60, maxBytes);
  p32(h + 64, AVI_WIDTH);
  p32(h + 68, AVI_HEIGHT);
  tag(h + 88, "LIST"); p32(h + 92, 4 + 64 + 48); tag(h + 96, "strl");
  tag(h + 100, "strh"); p32(h + 104, 56);
  tag(h + 108, "vids"); tag(h + 112, "MJPG");
  p32(h + 128, 1000);                // scale
  p32(h + 132, rate1000);            // rate = fps * 1000
  p32(h + 140, nFrames);
  p32(h + 144, maxBytes);
  p32(h + 148, 0xFFFFFFFFu);         // default quality
  p16(h + 160, AVI_WIDTH);           // rcFrame right
  p16(h + 162, AVI_HEIGHT);          // rcFrame bottom
  tag(h + 164, "strf"); p32(h + 168, 40);
  p32(h + 172, 40);
  p32(h + 176, AVI_WIDTH);
  p32(h + 180, AVI_HEIGHT);
  p16(h + 184, 1);
  p16(h + 186, 24);
  tag(h + 188, "MJPG");
  p32(h + 192, (uint32_t)AVI_WIDTH * AVI_HEIGHT * 3);
  tag(h + 212, "LIST"); p32(h + 216, moviList); tag(h + 220, "movi");
}

bool flushBuf() {
  if (wlen == 0) return true;
  size_t w = fwrite(wbuf, 1, wlen, fp);
  bool ok = (w == wlen);
  wlen = 0;
  return ok;
}

bool bufWrite(const void *d, size_t n) {
  const uint8_t *p = (const uint8_t *)d;
  while (n > 0) {
    size_t room = WBUF_SIZE - wlen;
    size_t c = n < room ? n : room;
    memcpy(wbuf + wlen, p, c);
    wlen += c; p += c; n -= c;
    if (wlen == WBUF_SIZE && !flushBuf()) return false;
  }
  return true;
}

void closeFile() {
  if (fp) { fclose(fp); fp = NULL; }
  wlen = 0;
}

// idx1 chunk: header + 16 bytes per frame, taken from entries.
bool writeIndex(const IdxEntry *e, uint32_t n) {
  uint8_t h[8];
  tag(h, "idx1"); p32(h + 4, 16 * n);
  if (!bufWrite(h, 8)) return false;
  for (uint32_t i = 0; i < n; i++) {
    uint8_t r[16];
    tag(r, "00dc"); p32(r + 4, 0x10); p32(r + 8, e[i].off); p32(r + 12, e[i].size);
    if (!bufWrite(r, 16)) return false;
  }
  return flushBuf();
}

void rates(uint32_t n, uint32_t durMs, uint32_t *usPerFrame, uint32_t *rate1000) {
  if (n == 0 || durMs == 0) {
    *usPerFrame = 1000000UL / DEFAULT_FPS;
    *rate1000 = DEFAULT_FPS * 1000UL;
    return;
  }
  *usPerFrame = (uint32_t)(((uint64_t)durMs * 1000ULL) / n);
  *rate1000 = (uint32_t)(((uint64_t)n * 1000000ULL) / durMs);
  if (*rate1000 == 0) *rate1000 = 1;
}

}  // namespace

bool aviBegin() {
  if (!wbuf) wbuf = (uint8_t *)heap_caps_malloc(WBUF_SIZE, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (!idx) idx = (IdxEntry *)heap_caps_malloc(sizeof(IdxEntry) * AVI_IDX_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!idx) idx = (IdxEntry *)malloc(sizeof(IdxEntry) * AVI_IDX_MAX);   // no PSRAM: last resort
  return wbuf != NULL && idx != NULL;
}

bool aviOpen(const char *path) {
  if (!wbuf || !idx) return false;
  closeFile();
  fp = fopen(path, "wb");
  if (!fp) return false;
  setvbuf(fp, NULL, _IONBF, 0);      // we do our own 32 KB buffering
  frames = 0; moviBytes = 0; maxChunk = 0; pos = AVI_HDR_SIZE;
  uint8_t h[AVI_HDR_SIZE];
  buildHeader(h, 0, 0, 0, 1000000UL / DEFAULT_FPS, DEFAULT_FPS * 1000UL, 0);
  startMs = millis();
  if (!bufWrite(h, AVI_HDR_SIZE)) { closeFile(); return false; }
  return true;
}

bool aviAddFrame(const uint8_t *jpg, size_t len) {
  if (!fp || len == 0 || frames >= AVI_IDX_MAX) return false;
  uint8_t h[8];
  tag(h, "00dc"); p32(h + 4, (uint32_t)len);
  idx[frames].off = pos - AVI_MOVI_TAG;
  idx[frames].size = (uint32_t)len;
  uint8_t pad = 0;
  size_t padded = (len + 1) & ~(size_t)1;
  if (!bufWrite(h, 8) || !bufWrite(jpg, len) || (padded != len && !bufWrite(&pad, 1))) return false;
  frames++;
  pos += 8 + (uint32_t)padded;
  moviBytes += 8 + (uint32_t)padded;
  if (len > maxChunk) maxChunk = (uint32_t)len;
  return true;
}

bool aviClose(AviResult *r) {
  if (!fp) return false;
  uint32_t dur = millis() - startMs;
  uint32_t us, rate;
  rates(frames, dur, &us, &rate);
  bool ok = writeIndex(idx, frames);
  uint32_t total = pos + 8 + 16 * frames;
  if (ok) {
    uint8_t h[AVI_HDR_SIZE];
    buildHeader(h, frames, total - 8, 4 + moviBytes, us, rate, maxChunk);
    ok = fseek(fp, 0, SEEK_SET) == 0 && fwrite(h, 1, AVI_HDR_SIZE, fp) == AVI_HDR_SIZE && fflush(fp) == 0 &&
         fsync(fileno(fp)) == 0;
  }
  if (r) { r->frames = frames; r->bytes = total; r->durMs = dur; r->fps = rate / 1000.0f; }
  closeFile();
  return ok;
}

void aviAbort() { closeFile(); }
bool aviIsOpen() { return fp != NULL; }
uint32_t aviFrames() { return frames; }
uint32_t aviBytes() { return pos; }
uint32_t aviElapsedMs() { return fp ? millis() - startMs : 0; }

bool aviRepair(const char *path, uint32_t *framesOut) {
  FILE *f = fopen(path, "r+b");
  if (!f) return false;
  bool ok = false;
  IdxEntry *tmp = (IdxEntry *)heap_caps_malloc(sizeof(IdxEntry) * AVI_IDX_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  do {
    if (!tmp) break;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    if (size < AVI_HDR_SIZE + 8) break;
    uint8_t h[AVI_HDR_SIZE];
    fseek(f, 0, SEEK_SET);
    if (fread(h, 1, AVI_HDR_SIZE, f) != AVI_HDR_SIZE) break;
    if (memcmp(h, "RIFF", 4) || memcmp(h + 8, "AVI ", 4) || memcmp(h + 24, "avih", 4) || memcmp(h + AVI_MOVI_TAG, "movi", 4)) break;
    uint32_t n = 0, p = AVI_HDR_SIZE, movi = 0, maxc = 0;
    while (n < AVI_IDX_MAX && (long)p + 10 <= size) {
      uint8_t c[10];
      if (fseek(f, p, SEEK_SET) != 0 || fread(c, 1, 10, f) != 10) break;
      uint32_t sz = c[4] | (c[5] << 8) | (c[6] << 16) | ((uint32_t)c[7] << 24);
      uint32_t padded = (sz + 1) & ~1UL;
      if (memcmp(c, "00dc", 4) || sz < 4 || sz > MAX_JPEG || (long)(p + 8 + padded) > size) break;
      if (c[8] != 0xFF || c[9] != 0xD8) break;           // not a JPEG start
      tmp[n].off = p - AVI_MOVI_TAG;
      tmp[n].size = sz;
      n++;
      p += 8 + padded;
      movi += 8 + padded;
      if (sz > maxc) maxc = sz;
    }
    if (n == 0) break;
    // idx1 goes right after the last complete frame; anything after it is cut off.
    fseek(f, p, SEEK_SET);
    uint8_t ih[8];
    tag(ih, "idx1"); p32(ih + 4, 16 * n);
    bool w = fwrite(ih, 1, 8, f) == 8;
    for (uint32_t i = 0; w && i < n; i++) {
      uint8_t r[16];
      tag(r, "00dc"); p32(r + 4, 0x10); p32(r + 8, tmp[i].off); p32(r + 12, tmp[i].size);
      w = fwrite(r, 1, 16, f) == 16;
    }
    if (!w) break;
    uint32_t total = p + 8 + 16 * n;
    buildHeader(h, n, total - 8, 4 + movi, 1000000UL / DEFAULT_FPS, DEFAULT_FPS * 1000UL, maxc);
    if (fseek(f, 0, SEEK_SET) != 0 || fwrite(h, 1, AVI_HDR_SIZE, f) != AVI_HDR_SIZE) break;
    fflush(f);
    fsync(fileno(f));
    (void)ftruncate(fileno(f), total);                   // drop the torn tail where the FS supports it
    if (framesOut) *framesOut = n;
    ok = true;
  } while (0);
  if (tmp) heap_caps_free(tmp);
  fclose(f);
  return ok;
}
