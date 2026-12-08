// The line coming from the UNO (D1 TX, 115200 8N1, newline-delimited JSON).
// With PIN_UNO_RX == 3 the UNO shares UART0 with the USB commands: the sketch runs one line
// reader on Serial and asks linkIsUnoLine() what each line is. With 13 the UNO has its own UART2.
#pragma once
#include <Arduino.h>
#include "config.h"

// Collects bytes into lines. '\r' is ignored; a line over UNO_LINE_MAX bytes is dropped whole.
struct LineReader {
  char buf[UNO_LINE_MAX + 1];
  uint16_t len = 0;
  bool overflow = false;
  bool done = false;
  uint32_t dropped = 0;
  // True when buf holds a complete non-empty line (NUL-terminated, length in len).
  bool feed(char c) {
    if (done) { len = 0; done = false; }
    if (c == '\n') {
      bool ok = !overflow && len > 0;
      if (overflow) dropped++;
      overflow = false;
      if (ok) { buf[len] = '\0'; done = true; return true; }
      len = 0;
      return false;
    }
    if (c == '\r' || overflow) return false;
    if (len < UNO_LINE_MAX) buf[len++] = c;
    else overflow = true;
    return false;
  }
};

void linkBegin();                                   // opens UART2 when PIN_UNO_RX == 13
// A line that starts with '{' and carries "device":"SafeRide-UNO" (anything else is a USB command).
bool linkIsUnoLine(const char *line);
// Main loop. Validates, classifies and forwards one UNO line (edited in place: a '\n' is
// appended temporarily, so line must have room for len + 1 bytes).
void linkHandleLine(char *line, size_t len);
void linkPoll();                                    // main loop: UART2 reader (13) and the 5 s silence timer
bool linkOk();                                      // a valid line arrived in the last 5 s
uint32_t linkLines();
uint32_t linkBad();                                 // dropped: too long, or not a valid line

// The last UNO crash, for the cancel command: true while it is under CRASH_CANCEL_MS old
// and was not cancelled yet.
bool linkCancellable(uint32_t *id, bool *hasBoot, uint32_t *boot);
void linkMarkCancelled();
