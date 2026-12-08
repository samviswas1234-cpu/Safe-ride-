#include "storage.h"
#include "avi.h"
#include "config.h"
#include <SD_MMC.h>
#include <dirent.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdio.h>
#include <esp_heap_caps.h>

#define REC_DIR     SD_ROOT "/rec"
#define BROKEN_DIR  SD_ROOT "/rec/broken"
#define EVENTS_DIR  SD_ROOT "/events"
#define MAX_REC_FILES 8192

static bool mounted = false;
static bool seqScanned = false;
static uint32_t nextSeq = 1;
static uint32_t eventsMb = 0;

const char *sdStateName(SdState s) {
  switch (s) {
    case SD_OK: return "ok";
    case SD_FULL: return "full";
    case SD_WRITE_ERROR: return "write_error";
    default: return "missing";
  }
}

// "000123.avi" -> 123, else false
static bool parseSeqName(const char *name, uint32_t *seq) {
  size_t n = strlen(name);
  if (n != 10 || strcmp(name + 6, ".avi") != 0) return false;
  uint32_t v = 0;
  for (int i = 0; i < 6; i++) {
    if (name[i] < '0' || name[i] > '9') return false;
    v = v * 10 + (name[i] - '0');
  }
  *seq = v;
  return true;
}

static void makeDir(const char *p) { mkdir(p, 0777); }   // EEXIST is fine

static uint32_t maxSeqIn(const char *dirPath) {
  uint32_t best = 0;
  DIR *d = opendir(dirPath);
  if (!d) return 0;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    uint32_t s;
    if (parseSeqName(e->d_name, &s) && s > best) best = s;
  }
  closedir(d);
  return best;
}

// Highest segment number in /rec and in every /events/<boot>_<id>/ folder.
static void scanSeq() {
  uint32_t best = maxSeqIn(REC_DIR);
  DIR *d = opendir(EVENTS_DIR);
  if (d) {
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
      if (e->d_name[0] == '.') continue;
      char sub[160];
      snprintf(sub, sizeof(sub), EVENTS_DIR "/%s", e->d_name);
      uint32_t s = maxSeqIn(sub);
      if (s > best) best = s;
    }
    closedir(d);
  }
  if (best + 1 > nextSeq) nextSeq = best + 1;
  seqScanned = true;
}

bool storageMount() {
  if (mounted) return true;
  // 1-bit mode: only CLK (14), CMD (15) and D0 (2) are used, so GPIO4, 12 and 13 stay free.
  if (!SD_MMC.begin("/sdcard", true, false, 20000)) return false;
  if (SD_MMC.cardType() == CARD_NONE) { SD_MMC.end(); return false; }
  mounted = true;
  makeDir(REC_DIR);
  makeDir(BROKEN_DIR);
  makeDir(EVENTS_DIR);
  if (!seqScanned) scanSeq();
  (void)SD_MMC.usedBytes();            // first call walks the FAT (1-2 s); later calls use the cached count
  return true;
}

void storageUnmount() {
  if (mounted) SD_MMC.end();
  mounted = false;
}

bool storageMounted() { return mounted; }

uint32_t storageNextSeq() { return nextSeq++; }
uint32_t storagePeekSeq() { return nextSeq; }

void storageSeqPath(uint32_t seq, char *out, size_t n) {
  snprintf(out, n, REC_DIR "/%06lu.avi", (unsigned long)seq);
}

void storageTotals(uint32_t *totalMb, uint32_t *freeMb) {
  uint64_t t = SD_MMC.totalBytes(), u = SD_MMC.usedBytes();
  if (totalMb) *totalMb = (uint32_t)(t / 1048576ULL);
  if (freeMb) *freeMb = (uint32_t)((t > u ? t - u : 0) / 1048576ULL);
}

static int cmpU32(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return x < y ? -1 : (x > y ? 1 : 0);
}

static void measureEvents() {
  uint64_t total = 0;
  DIR *d = opendir(EVENTS_DIR);
  if (d) {
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
      if (e->d_name[0] == '.') continue;
      char sub[160];
      snprintf(sub, sizeof(sub), EVENTS_DIR "/%s", e->d_name);
      DIR *s = opendir(sub);
      if (!s) continue;
      struct dirent *f;
      while ((f = readdir(s)) != NULL) {
        if (f->d_name[0] == '.') continue;
        char fp[320];
        snprintf(fp, sizeof(fp), "%s/%s", sub, f->d_name);
        struct stat st;
        if (stat(fp, &st) == 0) total += (uint64_t)st.st_size;
      }
      closedir(s);
    }
    closedir(d);
  }
  eventsMb = (uint32_t)(total / 1048576ULL);
}

SdState storageMaintain(uint32_t *deleted, uint32_t *freeOut) {
  uint32_t del = 0, freeMb = 0;
  storageTotals(NULL, &freeMb);
  if (freeMb < SD_DELETE_BELOW_MB) {
    uint32_t *seqs = (uint32_t *)heap_caps_malloc(sizeof(uint32_t) * MAX_REC_FILES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (seqs) {
      uint32_t n = 0;
      DIR *d = opendir(REC_DIR);
      if (d) {
        struct dirent *e;
        while ((e = readdir(d)) != NULL && n < MAX_REC_FILES) {
          uint32_t s;
          if (parseSeqName(e->d_name, &s)) seqs[n++] = s;
        }
        closedir(d);
      }
      qsort(seqs, n, sizeof(uint32_t), cmpU32);
      // The newest segment may be the one being written: never delete the last one.
      for (uint32_t i = 0; i + 1 < n && freeMb < SD_DELETE_UNTIL_MB; i++) {
        char p[48];
        storageSeqPath(seqs[i], p, sizeof(p));
        if (unlink(p) == 0) del++;
        storageTotals(NULL, &freeMb);
      }
      heap_caps_free(seqs);
    }
  }
  measureEvents();
  if (deleted) *deleted = del;
  if (freeOut) *freeOut = freeMb;
  return freeMb < SD_FULL_BELOW_MB ? SD_FULL : SD_OK;
}

uint32_t storageEventsMb() { return eventsMb; }

bool storageMoveBroken(const char *path) {
  const char *base = strrchr(path, '/');
  base = base ? base + 1 : path;
  char dst[96];
  snprintf(dst, sizeof(dst), BROKEN_DIR "/%s", base);
  if (rename(path, dst) == 0) return true;
  unlink(dst);
  if (rename(path, dst) == 0) return true;
  return unlink(path) == 0;
}

// Only the newest segments can be unfinished: every earlier one was finalised before the next
// one was opened, and an earlier boot already repaired its own last one.
void storageRepair(uint32_t *repaired, uint32_t *moved) {
  uint32_t rep = 0, mov = 0;
  uint32_t newest[3] = {0, 0, 0};              // descending
  DIR *d = opendir(REC_DIR);
  if (d) {
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
      uint32_t s;
      if (!parseSeqName(e->d_name, &s)) continue;
      for (int i = 0; i < 3; i++) {
        if (s > newest[i]) {
          for (int j = 2; j > i; j--) newest[j] = newest[j - 1];
          newest[i] = s;
          break;
        }
      }
    }
    closedir(d);
  }
  for (int i = 0; i < 3; i++) {
    if (newest[i] == 0) continue;
    char p[48];
    storageSeqPath(newest[i], p, sizeof(p));
    uint8_t h[12];
    FILE *f = fopen(p, "rb");
    if (!f) continue;
    size_t got = fread(h, 1, sizeof(h), f);
    fclose(f);
    bool unfinished = got < sizeof(h) || memcmp(h, "RIFF", 4) != 0 ||
                      (h[4] | h[5] | h[6] | h[7]) == 0;    // RIFF size 0 = never finalised
    if (!unfinished) continue;
    if (aviRepair(p, NULL)) rep++;
    else if (storageMoveBroken(p)) mov++;
  }
  if (repaired) *repaired = rep;
  if (moved) *moved = mov;
}

bool storageRemoveTree(const char *dir) {
  DIR *d = opendir(dir);
  if (!d) return false;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    if (e->d_name[0] == '.') continue;
    char p[320];
    snprintf(p, sizeof(p), "%s/%s", dir, e->d_name);
    unlink(p);
  }
  closedir(d);
  return rmdir(dir) == 0;
}
