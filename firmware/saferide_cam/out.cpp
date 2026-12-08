#include "out.h"
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

#define OUT_ITEM_MAX    256
#define OUT_QUEUE_DEPTH 16

namespace {
struct Item { uint16_t n; char text[OUT_ITEM_MAX]; };
QueueHandle_t q = NULL;
}

void Line::send() {
  b[n++] = '\n';
  Serial.write((const uint8_t *)b, n);
  bleSendLine(b, n);                       // queued for the phone; no-op unless connected
  n--;
  b[n] = '\0';
}

void outBegin() {
  q = xQueueCreate(OUT_QUEUE_DEPTH, sizeof(Item));
}

void outHeader(Line &l, const char *type) {
  l.add("{\"device\":\"" DEVICE_NAME "\",\"fw\":\"" FW_VERSION "\",\"type\":\"%s\"", type);
}

void outStatus(const char *status, const char *fmt, ...) {
  if (!q) return;
  Item it;
  int n = snprintf(it.text, sizeof(it.text), "{\"device\":\"" DEVICE_NAME "\",\"fw\":\"" FW_VERSION "\",\"type\":\"status\",\"status\":\"%s\"", status);
  if (n < 0 || n >= (int)sizeof(it.text)) return;
  if (fmt) {
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(it.text + n, sizeof(it.text) - 2 - n, fmt, ap);
    va_end(ap);
    if (r > 0) n += ((size_t)r < sizeof(it.text) - 2 - n) ? r : (int)(sizeof(it.text) - 2 - n);
  }
  it.text[n++] = '}';
  it.text[n] = '\0';
  it.n = (uint16_t)n;
  xQueueSend(q, &it, 0);
}

void outDrain() {
  if (!q) return;
  Item it;
  while (xQueueReceive(q, &it, 0) == pdTRUE) {
    it.text[it.n] = '\n';
    Serial.write((const uint8_t *)it.text, it.n + 1);
    bleSendLine(it.text, it.n + 1);
  }
}

void outAckOk(const char *name, const char *info) {
  Line l;
  outHeader(l, "ack");
  l.add(",\"cmd\":\"%s\",\"ok\":true", name);
  if (info) l.add(",\"info\":\"%s\"", info);
  l.end();
  l.send();
}

void outAckErr(const char *name, const char *err) {
  Line l;
  outHeader(l, "ack");
  l.add(",\"cmd\":\"%s\",\"ok\":false,\"error\":\"%s\"", name, err);
  l.end();
  l.send();
}
