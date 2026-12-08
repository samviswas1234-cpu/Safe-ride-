// Output of newline-delimited JSON lines to USB serial (UART0 TX) and the phone (BLE).
// Only the Arduino loop() task writes to Serial. Other tasks (recorder, clip, cloud) hand their
// status lines over through a queue (outStatus) and loop() prints them (outDrain).
#pragma once
#include <Arduino.h>
#include <stdarg.h>
#include "config.h"
#include "ble.h"
#include "cloud.h"

struct Line {
  char b[CLOUD_MSG_MAX + 1];
  size_t n;
  Line() : n(0) { b[0] = '\0'; }
  __attribute__((format(printf, 2, 3))) void add(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(b + n, sizeof(b) - 1 - n, fmt, ap);
    va_end(ap);
    if (r > 0) n += ((size_t)r < sizeof(b) - 1 - n) ? (size_t)r : (sizeof(b) - 1 - n);
    b[n] = '\0';
  }
  // JSON string contents (escapes quote, backslash and control characters)
  void esc(const char *s) {
    for (; *s; s++) {
      unsigned char ch = (unsigned char)*s;
      if (ch == '"' || ch == '\\') add("\\%c", ch);
      else if (ch < 0x20) add("\\u%04x", ch);
      else add("%c", ch);
    }
  }
  void end() { add("}"); }
  void send();          // loop() task only: Serial + BLE
};

void outBegin();
void outHeader(Line &l, const char *type);
// Any task. extra is a printf format for more fields, each starting with a comma, e.g.
// outStatus("rec_segment", ",\"seq\":%u", seq). Dropped silently when the queue is full.
__attribute__((format(printf, 2, 3))) void outStatus(const char *status, const char *fmt = NULL, ...);
void outDrain();        // loop() task: print what outStatus() queued
void outAckOk(const char *name, const char *info = NULL);
void outAckErr(const char *name, const char *err);
