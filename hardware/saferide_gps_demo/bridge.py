"""
SafeRide laptop-to-Supabase bridge (stationary demo only).

Install:
  python -m pip install pyserial

Set environment variables before running:
  SAFERIDE_DEVICE_TOKEN = private device token
  SAFERIDE_SERIAL_PORT = your Arduino port (e.g. COM5 or /dev/ttyACM0)

Run:
  python bridge.py

Do not publish your device token or commit it to GitHub.
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error

try:
    import serial
except ImportError:
    print("Missing pyserial. Install with: python -m pip install pyserial")
    sys.exit(1)

PROJECT_URL = "https://zplvezdjerigobugubgc.supabase.co"
FUNCTION_URL = PROJECT_URL + "/functions/v1/ingest-gps"
DEVICE_CODE = "SR-DEMO-001"
TOKEN = os.environ.get("SAFERIDE_DEVICE_TOKEN", "").strip()
PORT = os.environ.get("SAFERIDE_SERIAL_PORT", "").strip()
BAUD = 115200

if len(TOKEN) < 24:
    sys.exit("Set SAFERIDE_DEVICE_TOKEN in your environment first.")
if not PORT:
    sys.exit("Set SAFERIDE_SERIAL_PORT to the Arduino serial port first.")

def send_reading(payload):
    body = {
        "device_code": DEVICE_CODE,
        "latitude": payload["latitude"],
        "longitude": payload["longitude"],
        "accuracy_m": payload.get("accuracy_m"),
    }
    req = urllib.request.Request(
        FUNCTION_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-device-token": TOKEN,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as response:
        return response.status, response.read().decode("utf-8")

print("SafeRide demo bridge starting. Keep the device stationary.")
with serial.Serial(PORT, BAUD, timeout=1) as board:
    time.sleep(2)
    while True:
        line = board.readline().decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if "latitude" not in item or "longitude" not in item:
            print(item.get("status", "Waiting for GPS fix..."))
            continue
        try:
            status, response = send_reading(item)
            print("GPS uploaded:", response)
        except urllib.error.HTTPError as exc:
            print("Upload error:", exc.code, exc.read().decode("utf-8", errors="replace"))
        except Exception as exc:
            print("Connection error:", exc)
        time.sleep(1)
