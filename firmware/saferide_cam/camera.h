// OV2640 on the AI-Thinker ESP32-CAM: MJPEG frames into PSRAM.
#pragma once
#include <Arduino.h>
#include <esp_camera.h>

bool camStart();              // one attempt; the recorder retries every REC_RETRY_MS
void camStop();
bool camRunning();
int camLastError();           // esp_err_t of the last failed camStart()
