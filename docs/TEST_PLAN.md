# SafeRide test plan

This checklist turns section 7 of `docs/ARCHITECTURE.md` into steps you can tick off.
Stages 1 to 3 cover the ESP32 hardware and firmware. Stage 4 covers the Wi-Fi and cloud upload path. Stage 5 covers the Convex + Clerk backend. Stage 6 covers recovery.

SafeRide is a prototype. It is not a certified safety device. Do not use it while riding.

This repository holds the backend and firmware only. Dashboard checks (map, status panels, Web Serial, preview mode) belong to the frontend repository's own test plan.

## Stage 1: Hardware checks

- [ ] Inspect the GPS, OLED and MPU-6050 (if fitted) board voltage markings. Confirm they match the supply voltage used.
- [ ] Confirm common ground between the ESP32, GPS, OLED and MPU-6050.
- [ ] Confirm GPS TX reaches ESP32 GPIO16 (RX2). GPS RX to GPIO17 is optional.
- [ ] Confirm OLED SDA/SCL (and MPU-6050) use GPIO21 (SDA) and GPIO22 (SCL).
- [ ] Connect the ESP32 to the laptop with a data-capable USB cable (not charge-only). Note the COM port it appears on.

## Stage 2: Firmware checks

- [ ] In the Arduino IDE, install the ESP32 board package and select **ESP32 Dev Module** (`esp32:esp32:esp32`) and the correct port.
- [ ] Install `TinyGPSPlus` and `SSD1306Ascii` (see `firmware/saferide_esp32/README.md`). WiFi, WiFiClientSecure, HTTPClient and Preferences come with the ESP32 core.
- [ ] Upload `firmware/saferide_esp32/saferide_esp32.ino`.
- [ ] Open the Serial Monitor at 115200 baud.
- [ ] Confirm newline-delimited JSON appears, including a `boot` status line with device `SafeRide-ESP32` and `fw` `2.0.0`.
- [ ] Run `help`, `status`, `diag` and `selftest`. Confirm each answers, and `diag` reports `free_ram`, `wifi`, `rssi`, `cloud`, `uploads_ok`, `uploads_failed` and `last_http`.
- [ ] Close the Serial Monitor before running scripts or the browser. Only one program can hold the port.
- [ ] Test outdoors or near a clear view of the sky, and confirm a GPS fix (`"fix":true`) appears.
- [ ] Confirm the OLED shows status. If an MPU-6050 is fitted, confirm it is detected.
- [ ] Run `sim`. Confirm simulated telemetry carries `sim:true`.
- [ ] Run `crash`, then `cancel` within 10 s. Confirm both appear on serial and the alert clears.

## Stage 3: Provisioning checks

- [ ] Create a device and issue a pairing code with `npx convex run admin:createDevice` and `npx convex run admin:issueClaimCode` (see `convex/README.md`).
- [ ] Run `pwsh scripts/provision-esp32.ps1 -Port COM5 -DeviceCode SR-DEMO-001 -Ssid "MyNetwork"` (use your port, device code and network). Confirm it does not print the Wi-Fi password or the token.
- [ ] Run `config`. Confirm it shows the SSID, URL, `cloud` state and interval, and never the password or token.
- [ ] Confirm the stored URL is the deployment's `.convex.site` address, not `.convex.cloud`.
- [ ] Reset the board. Confirm the settings are still there (NVS persists).
- [ ] Run `interval 9`. Confirm it is rejected. Run `interval 10`, then `interval 30`. Confirm both are accepted.
- [ ] Run `forget`, then `config`. Confirm Wi-Fi, token and URL are cleared. Re-provision afterwards.

## Stage 4: Wi-Fi and cloud upload checks

Use a Convex dev deployment, never production.

- [ ] Run `cloud on`. Confirm `diag` shows `wifi` moving from `connecting` to `connected` and a plausible `rssi`.
- [ ] Before pairing, confirm uploads are refused. `diag` shows `last_http` 403 and `uploads_failed` rising.
- [ ] Pair the device with its claim code (the owner signs in and claims it).
- [ ] Confirm `diag` now shows `cloud` `ready`, `last_http` 200 and `uploads_ok` rising.
- [ ] Confirm the dashboard, or `npx convex run`, shows the device status updating about every 30 s (the default `interval`).
- [ ] Confirm GPS history is stored only if history is enabled for that device.
- [ ] Confirm simulated telemetry (`sim`) is not uploaded: `uploads_ok` does not rise while `sim` runs.
- [ ] Trigger `crash` then `cancel`. Confirm both appear in `emergencyEvents`, in that order, and the event shows as cancelled.
- [ ] Trigger a simulated crash (`crash`). Confirm it is stored with status `test`, not `detected`.
- [ ] Switch off the Wi-Fi network (or phone hotspot). Confirm `wifi` leaves `connected`, GPS and crash detection keep running, and USB JSON lines keep flowing.
- [ ] Trigger a crash and cancel while offline, then restore Wi-Fi. Confirm both events arrive in order. Telemetry sent during the outage is not replayed.
- [ ] Restore Wi-Fi. Confirm the device reconnects on its own and uploads resume without a reset.
- [ ] Revoke the token with `admin:revokeDeviceTokens` (or `devices.revokeUploadTokens`). Confirm `last_http` 401 and `cloud` `auth_failed`. Reissue and re-provision to recover.
- [ ] With two devices, confirm each device's uploads update only its own status (a token is bound to one device).

## Stage 4b: Crash alerts

- [ ] Set the alert env vars on the deployment and run `scripts/setup-telegram-webhook.ts`. Confirm it reports the bot's webhook URL with no delivery error.
- [ ] Add an email contact. Confirm the confirmation email arrives from `alerts@saferide.grk2012.me` and is not in spam. Opening the link shows a Confirm button, and the contact stays pending until it is pressed.
- [ ] Add a Telegram contact. Open the returned link and tap Start. Confirm the bot replies with the device name and the contact turns active.
- [ ] Run `alerts.sendTest`. Confirm both contacts get a message marked as a test. A second test within a minute is refused.
- [ ] Confirm `sim(40)` then `sim(0)` gives a crash with source `simulated`, stored as a test, and nobody is alerted.
- [ ] Trigger a real crash: post a `gps_decel` event with `curl` and the device token, or use a real deceleration. Do not cancel. Confirm both contacts get the alert about 15 s later, with a working map link.
- [ ] Trigger a real crash and press cancel within 10 s. Confirm nobody gets anything.
- [ ] Cancel a crash after the alert went out (post the cancel later with `curl`). Confirm the contacts get the "cancelled" follow-up.
- [ ] Use an email's unsubscribe link, and send `/stop` to the bot. Confirm both contacts are removed and get nothing on the next test.
- [ ] Check `alerts.deliveries` shows every message, and the error text when a channel is not configured.

## Stage 5: Backend (Convex + Clerk)

Use a Convex dev deployment and a Clerk development instance, never production. Run these from the repository root.

- [ ] Run `npm test` and `npm run typecheck`. Both pass.
- [ ] Run `npm test`. It passes, including the protocol and migration tests.
- [ ] Start a dev deployment (`npx convex dev`) and set `CLERK_JWT_ISSUER_DOMAIN`. See `convex/README.md`.
- [ ] Sign up or sign in through Clerk (email, password, email code), using the frontend repository or the `scripts/` helpers.
- [ ] Pair the device with the code. Confirm success and that the device appears under `devices.mine`.
- [ ] Enter a wrong code. Confirm a readable error ("Pairing code is invalid, expired, or already used."), not a raw exception.
- [ ] Enter an expired code (issue one with a short `ttlMinutes`). Confirm the same readable error.
- [ ] Reuse an already-claimed code. Confirm a readable error and no second pairing.
- [ ] Enter five wrong codes, then a sixth. Confirm "Too many failed attempts. Wait 15 minutes and try again." even for a correct code.
- [ ] Send an invalid body to `POST /device/telemetry` (for example `fix:true` with lat 200). Confirm 400 and nothing is written.
- [ ] Send a body over 2 KB. Confirm 413.
- [ ] Send two telemetry posts less than 1 s apart. Confirm the second gets 429.
- [ ] Call the endpoints with no token and with a wrong token. Confirm 401.
- [ ] Turn history on. Confirm readings appear only after that change, then turn it off.
- [ ] Optional browser path: forward a serial line through `telemetry.ingest` and `events.report` from the frontend, and confirm the same result as the direct upload.
- [ ] Optional: confirm `admin:releaseDevice` revokes the device's upload token.
- [ ] Pair two devices to one account. Confirm `devices.list` returns both and `devices.status` works for each.
- [ ] Add and confirm an emergency contact, then call `devices.release`. Confirm `devices.list` no longer has the device, its upload token gets 401, and after pairing it to a second account that account sees no contacts, events or position.
- [ ] Bluetooth link check on a provisioned board (firmware 2.2.0+): `devices.linkChallenge`, send `prove(<nonce>)` over BLE, pass the `proof` to `devices.verifyLink`. Confirm `verified:true`. Repeat with a board of another device record and with a reused proof. Confirm both are refused.

## Stage 6: Recovery checks

- [ ] Test GPS signal unavailable (move indoors). Confirm "no fix" is reported, not a stale fix.
- [ ] Test malformed serial input. Send a line such as `hello` or `{"type":"gps"` to the protocol parser (`scripts/protocol/`). Confirm it is ignored and nothing crashes.
- [ ] Test an oversized line (over 512 characters). Confirm it is discarded and the next valid line still works.
- [ ] Test the serial port already in use (open the Serial Monitor first). Confirm the script reports a readable error.
- [ ] Unplug the cable during operation. Confirm the device keeps running on its own power source, and uploads continue if it was powered separately.
- [ ] Power-cycle the board with Wi-Fi in range. Confirm it reconnects and uploads without re-provisioning.

## Sign-off

- [ ] Stages 1 to 3 and 6 passed on the board used for the demonstration.
- [ ] Stage 4 passed on a Convex dev deployment, or is marked not applicable.
- [ ] Stage 5 passed from the repository root.
- [ ] Dashboard checks were run from the frontend repository, or are marked not applicable.
- [ ] Safety notes from `docs/ARCHITECTURE.md` section 6 were shown to every tester.
