// Minimal MJPEG AVI writer for one 30 s segment. See avi.cpp for the file layout.
#pragma once
#include <Arduino.h>

struct AviResult {
  uint32_t frames;
  uint32_t bytes;      // final file size
  uint32_t durMs;      // wall time the segment was open
  float fps;           // measured
};

#define AVI_IDX_MAX 4000          // most frames one segment can hold (index lives in PSRAM)

bool aviBegin();                                   // allocate the 32 KB write buffer and the index, once
bool aviOpen(const char *path);                    // headers with placeholder sizes (RIFF size 0 = unfinished)
bool aviAddFrame(const uint8_t *jpg, size_t len);  // false: write error (or index full)
bool aviClose(AviResult *r);                       // idx1, header patch with the measured fps, fsync
void aviAbort();                                   // close without finalising (after a write error)
bool aviIsOpen();
uint32_t aviFrames();
uint32_t aviBytes();                               // bytes of this segment so far
uint32_t aviElapsedMs();                           // since aviOpen()
// Rebuild idx1 and the headers of an unfinished file. false if it holds no complete frame.
bool aviRepair(const char *path, uint32_t *framesOut);
