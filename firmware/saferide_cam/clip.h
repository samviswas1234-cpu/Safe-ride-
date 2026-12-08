// Crash clips: protect the 30 s segment that was recording when the UNO reported a crash, and
// upload it to Convex once Wi-Fi is up (three steps, see convex/lib/clip.ts).
//   crash line      -> clipOnEvent(): remember (boot, id, segment, offset)
//   segment closes  -> clipOnSegmentClosed(): move it to /events/<boot>_<id>/ + event.json
//   clip task       -> /device/clip-url, POST the file, /device/clip; state kept in event.json
#pragma once
#include <Arduino.h>

void clipBegin();                                        // create the task (core 0, priority 1)
void clipOnEvent(const char *line, size_t len);          // main loop: a UNO "event" line (crash / crash_cancelled)
void clipOnSegmentClosed(uint32_t seq);                  // recorder task

struct ClipView {
  uint32_t boot, id, bytes, attempts;
  const char *state;          // "waiting" "uploading" "retry" "saved" "expired"
};
int clipCount();
bool clipGet(int index, ClipView *out);
int clipPending();            // waiting, uploading or retry
// events clear <boot>_<id>: delete that event's folder. NULL on success, else a short error.
const char *clipClear(const char *name);
