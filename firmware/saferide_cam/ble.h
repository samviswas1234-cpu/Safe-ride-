// BLE link for the SafeRide ESP32-CAM firmware: Nordic UART Service (NUS) carrying the same
// newline-delimited JSON as USB serial, plus a safe subset of the commands.
// NimBLE-Arduino 2.x. All Serial access stays in the main loop: the NimBLE host task only
// touches the queues in ble.cpp, and the main loop drains them (pollBle() in the sketch).
#ifndef SAFERIDE_BLE_H
#define SAFERIDE_BLE_H

#include <Arduino.h>

// New bonds are only accepted this long after boot, or after the USB command "pair" (bleOpenPairingWindow).
#define BLE_PAIRING_WINDOW_MS  120000UL

// Connection events handed from the NimBLE host task to the main loop.
enum { BLE_EVT_CONNECTED = 1, BLE_EVT_DISCONNECTED = 2 };

// Call once from setup(). Starts advertising as "SafeRide-XXXX" (XXXX = last 2 bytes of the BT MAC).
void bleBegin();

// Queue one JSON line (including its '\n') for the phone. Main loop only. Never blocks:
// dropped when nobody is connected, subscribed and encrypted, or when the queue is full
// (whole lines are dropped, never half of one). Notifications go out from blePump().
void bleSendLine(const char *b, size_t n);

// Main loop: send queued notification chunks (MTU - 3 bytes each) and latch the pairing window.
void blePump();

// Main loop: next byte written by the phone (false when empty). bleRxDropped() reports, once,
// that bytes were lost because the queue was full, so the caller can discard the broken line.
bool blePopRx(uint8_t *c);
bool bleRxDropped();

// Main loop: next connection event (BLE_EVT_*), false when none.
bool blePopEvent(uint8_t *ev);

// Main loop: forget all bonded phones and disconnect the current one. Call right after sending the
// ack; the work is deferred (non-blocking) until blePump() has flushed that ack. New bonds are
// only possible in the pairing window after the next boot.
void bleUnbondAll();

// Re-open the pairing window for BLE_PAIRING_WINDOW_MS (the USB-only "pair" command).
void bleOpenPairingWindow();
bool blePairingOpen();

// True if the command word (lower case) may be used over Bluetooth.
bool bleAllowedCommand(const char *word);

#endif
