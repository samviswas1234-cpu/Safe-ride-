// The recorder task: camera -> MJPEG AVI segments on the SD card. It never waits for the UNO,
// Wi-Fi or Bluetooth.
#pragma once
#include <Arduino.h>
#include "storage.h"

struct RecInfo {
  bool camOk;
  SdState sd;
  bool recOn;               // a segment is open and frames are being written
  uint32_t seq;             // segment being written (0 before the first one)
  uint32_t segments;        // closed since boot
  uint32_t lastClosedMs;    // millis() of the last closed segment (0 = none yet)
  uint32_t sdTotalMb, sdFreeMb, eventsMb;
  float lastFps;
};

// Start the camera and mount the card (both may fail: the task retries), then start the task.
void recorderBegin();
RecInfo recorderInfo();
// For the clip module: the segment a crash right now belongs to (the open one, else the next one),
// and how far into it we are.
uint32_t recorderCurrentSeq();
uint32_t recorderSegmentElapsedMs();
