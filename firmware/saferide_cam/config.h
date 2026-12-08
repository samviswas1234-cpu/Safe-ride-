// SafeRide ESP32-CAM firmware: build-time settings shared by every module.
#pragma once
#include <Arduino.h>

#define FW_VERSION   "0.2.0"
#define DEVICE_NAME  "SafeRide-CAM"

// Where the UNO's D1 (TX) wire is connected on the CAM. Two choices only:
//   3   U0R. The UNO lines arrive on UART0 (Serial), the same port the USB commands use. The
//       wire must be unplugged to flash the CAM. This is how the owner's board is wired.
//   13  GPIO13, UART2 RX only. USB stays free for flashing and commands (SD runs in 1-bit mode,
//       so GPIO13 is not used by the card).
// Never use GPIO 0, 2, 4, 12, 14, 15 or 16 for anything else: they are boot strap, SD, flash LED
// or PSRAM pins on the AI-Thinker ESP32-CAM.
#ifndef PIN_UNO_RX
#define PIN_UNO_RX   3
#endif
#if PIN_UNO_RX != 3 && PIN_UNO_RX != 13
#error "PIN_UNO_RX must be 3 (U0R) or 13"
#endif

#define USB_BAUD     115200UL
#define UNO_BAUD     115200UL

// Recorder
#define REC_FRAME_SIZE      FRAMESIZE_VGA     // 640x480, must match AVI_WIDTH/AVI_HEIGHT
#define AVI_WIDTH           640
#define AVI_HEIGHT          480
#define REC_JPEG_QUALITY    12
#define REC_FB_COUNT        2
#define REC_XCLK_HZ         20000000
#define REC_SEGMENT_MS      30000UL
#define REC_MIN_FRAME_MS    95UL              // about 10 fps: keeps a segment near 9 MB
#define REC_MAX_SEGMENT_BYTES (18UL * 1024 * 1024)   // the backend refuses clips over 20 MB
#define REC_RETRY_MS        5000UL            // camera start / SD mount retry period

// Storage policy (megabytes)
#define SD_DELETE_BELOW_MB  1024UL            // start loop deletion under this much free space
#define SD_DELETE_UNTIL_MB  1536UL            // ... and delete oldest /rec files until this much is free
#define SD_FULL_BELOW_MB    256UL             // nothing deletable and under this: sd_full

// Link to the UNO
#define UNO_LINE_MAX            512
#define UNO_LINK_TIMEOUT_MS 5000UL
#define CRASH_CANCEL_MS     10000UL

// Output
#define DIAG_INTERVAL_MS    10000UL
#define HEALTH_INTERVAL_MS  60000UL
