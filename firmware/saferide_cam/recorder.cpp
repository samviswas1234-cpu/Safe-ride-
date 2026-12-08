#include "recorder.h"
#include "avi.h"
#include "camera.h"
#include "clip.h"
#include "config.h"
#include "out.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

#define REC_TASK_STACK 8192
#define REC_TASK_PRIO  5
#define REC_TASK_CORE  1
#define CAM_MAX_FAILS  20          // frames in a row without a picture before the camera counts as lost

namespace {

volatile bool camOk = false;
volatile SdState sdState = SD_MISSING;
volatile bool recOn = false;
volatile uint32_t curSeq = 0;      // open segment
volatile uint32_t segments = 0, lastClosedMs = 0;
volatile uint32_t sdTotalMb = 0, sdFreeMb = 0;
volatile float lastFps = 0;
char curPath[48];

void announceSd(SdState s) {
  uint32_t t = 0, f = 0;
  if (s == SD_OK) storageTotals(&t, &f);
  sdTotalMb = t;
  if (s == SD_OK) sdFreeMb = f;
  switch (s) {
    case SD_OK: outStatus("sd_ok", ",\"sd_total_mb\":%u,\"sd_free_mb\":%u", (unsigned)t, (unsigned)f); break;
    case SD_FULL: outStatus("sd_full", ",\"sd_free_mb\":%u", (unsigned)sdFreeMb); break;
    case SD_WRITE_ERROR: outStatus("sd_write_error"); break;
    default: outStatus("sd_missing"); break;
  }
}

void setSd(SdState s) {
  if (sdState == s) return;
  sdState = s;
  announceSd(s);
}

// A write or fsync failed (or the card went away): drop the segment, remount, carry on.
void writeError(bool haveFile) {
  recOn = false;
  if (aviIsOpen()) aviAbort();
  setSd(SD_WRITE_ERROR);
  storageUnmount();
  if (storageMount()) {
    if (haveFile) {                          // the half-written segment is finished as far as it goes
      if (!aviRepair(curPath, NULL)) storageMoveBroken(curPath);
    }
    setSd(SD_OK);
  } else {
    setSd(SD_MISSING);
  }
}

void bootRepair() {
  uint32_t rep = 0, mov = 0;
  storageRepair(&rep, &mov);
  if (rep || mov) outStatus("rec_repaired", ",\"repaired\":%u,\"moved_broken\":%u", (unsigned)rep, (unsigned)mov);
}

// After a segment is closed (or the card was mounted): enforce the free-space policy.
void maintain() {
  uint32_t del = 0, fr = 0;
  SdState s = storageMaintain(&del, &fr);
  sdFreeMb = fr;
  if (del) outStatus("rec_pruned", ",\"deleted\":%u,\"sd_free_mb\":%u", (unsigned)del, (unsigned)fr);
  setSd(s);
}

void closeSegment() {
  AviResult r;
  uint32_t seq = curSeq;
  bool ok = aviClose(&r);
  recOn = false;
  if (!ok) {
    outStatus("rec_close_failed", ",\"seq\":%u", (unsigned)seq);
    clipOnSegmentClosed(seq);                // a crash segment is kept even if the tail is torn
    writeError(true);
    return;
  }
  segments = segments + 1;
  lastClosedMs = millis() ? millis() : 1;
  lastFps = r.fps;
  outStatus("rec_segment", ",\"seq\":%u,\"bytes\":%u,\"frames\":%u,\"fps\":%.1f", (unsigned)seq, (unsigned)r.bytes,
            (unsigned)r.frames, r.fps);
  clipOnSegmentClosed(seq);
  maintain();
}

void recTask(void *) {
  uint32_t lastCamTry = 0, lastSdTry = 0, camFails = 0, lastFrameMs = 0, lastFullTry = 0;
  bool repaired = false;
  bool camAnnounced = !camOk;            // the failure at boot was already reported
  lastCamTry = lastSdTry = millis();
  for (;;) {
    uint32_t now = millis();

    // ---- camera ----
    if (!camRunning()) {
      if (camOk) { camOk = false; }
      if (now - lastCamTry >= REC_RETRY_MS) {
        lastCamTry = now;
        if (camStart()) {
          camOk = true; camFails = 0; camAnnounced = false;
          outStatus("cam_ok");
        } else if (!camAnnounced) {              // report the change once, not every retry
          camAnnounced = true;
          outStatus("cam_error", ",\"err\":\"0x%x\"", (unsigned)camLastError());
        }
      }
      if (!camRunning()) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
    }

    // ---- card ----
    if (sdState == SD_MISSING || sdState == SD_WRITE_ERROR) {
      if (!storageMounted() && now - lastSdTry >= REC_RETRY_MS) {
        lastSdTry = now;
        if (storageMount()) { repaired = false; setSd(SD_OK); }
      } else if (storageMounted() && sdState == SD_WRITE_ERROR) {
        setSd(SD_OK);
      }
      if (sdState == SD_MISSING || sdState == SD_WRITE_ERROR) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
    }
    if (sdState == SD_OK && !repaired) {
      repaired = true;
      bootRepair();
      maintain();
      if (sdState != SD_OK) continue;
    }
    if (sdState == SD_FULL) {
      if (now - lastFullTry >= 10000) { lastFullTry = now ? now : 1; maintain(); }
      vTaskDelay(pdMS_TO_TICKS(200));
      continue;
    }

    // ---- segment ----
    if (!aviIsOpen()) {
      uint32_t seq = storageNextSeq();
      storageSeqPath(seq, curPath, sizeof(curPath));
      curSeq = seq;
      if (!aviOpen(curPath)) { writeError(false); continue; }
      recOn = true;
      lastFrameMs = 0;
    }

    camera_fb_t *fb = esp_camera_fb_get();
    if (!fb) {
      if (++camFails >= CAM_MAX_FAILS) {
        camFails = 0;
        closeSegment();
        camStop();
        camOk = false;
        camAnnounced = true;
        lastCamTry = millis();
        outStatus("cam_error", ",\"err\":\"no_frames\"");
      } else {
        vTaskDelay(pdMS_TO_TICKS(20));
      }
      continue;
    }
    camFails = 0;
    now = millis();
    if (lastFrameMs != 0 && now - lastFrameMs < REC_MIN_FRAME_MS) {      // about 10 fps is enough
      esp_camera_fb_return(fb);
      vTaskDelay(1);
      continue;
    }
    lastFrameMs = now ? now : 1;
    bool ok = aviAddFrame(fb->buf, fb->len);
    esp_camera_fb_return(fb);
    if (!ok) { writeError(true); continue; }

    if (aviElapsedMs() >= REC_SEGMENT_MS || aviBytes() >= REC_MAX_SEGMENT_BYTES || aviFrames() >= AVI_IDX_MAX - 1) {
      closeSegment();
    }
  }
}

}  // namespace

void recorderBegin() {
  if (!aviBegin()) outStatus("rec_error", ",\"error\":\"no memory for the write buffer\"");
  if (camStart()) { camOk = true; outStatus("cam_ok"); }
  else outStatus("cam_error", ",\"err\":\"0x%x\"", (unsigned)camLastError());
  if (storageMount()) { setSd(SD_OK); }
  else { sdState = SD_MISSING; announceSd(SD_MISSING); }
  xTaskCreatePinnedToCore(recTask, "rec", REC_TASK_STACK, NULL, REC_TASK_PRIO, NULL, REC_TASK_CORE);
}

RecInfo recorderInfo() {
  RecInfo r;
  r.camOk = camOk;
  r.sd = sdState;
  r.recOn = recOn;
  r.seq = curSeq;
  r.segments = segments;
  r.lastClosedMs = lastClosedMs;
  r.sdTotalMb = sdTotalMb;
  r.sdFreeMb = sdFreeMb;
  r.eventsMb = storageEventsMb();
  r.lastFps = lastFps;
  return r;
}

uint32_t recorderCurrentSeq() {
  return recOn ? curSeq : storagePeekSeq();
}

uint32_t recorderSegmentElapsedMs() { return recOn ? aviElapsedMs() : 0; }
