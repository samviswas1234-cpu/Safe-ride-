# SafeRide: Future Changes

Planned changes that are **not** part of the current build. Each entry says what changes, why, and what it touches. Add new items at the end of "Planned".

---

## Planned

### 1. Merge with the frontend repository

The dashboard lives in a separate frontend repository. Merge it with this one so the Convex functions and the UI that calls them ship together. Touches: repository layout (`convex/` stays at the root), CI (`test.yml`, `deploy.yml`) and the docs.

### 2. Over-the-air (OTA) firmware updates for the ESP32-CAM

Today the CAM is flashed over USB only, with the `huge_app` partition scheme (3 MB app, no OTA slot). OTA would let a deployed device take a new build without a cable. It needs an OTA partition layout (a smaller app, which the camera, TLS and BLE build must still fit), signed images and a rollback path. Touches: `firmware/saferide_cam/`, partition table, and the backend (to host or announce versions). The UNO has no radio and stays on USB.

### 3. Provisioning without USB

Wi-Fi credentials and the upload token are written over USB with `scripts/provision-esp32.ps1`. The hotspot name and password already go over BLE from the phone. The upload token and URL still need USB (`token` and `url` are USB only). Moving them to the phone needs a safe hand-over that never sends the token over BLE. Touches: `firmware/saferide_cam/` and the phone app.

### 4. Flash and NVS encryption

The Wi-Fi password and token are stored in NVS without encryption. Enabling ESP32 flash encryption and NVS encryption protects them if the flash is dumped. It changes how the board is flashed. Touches: firmware build and provisioning steps.

### 5. Cellular upload (SIM7600-class modem)

For rides without Wi-Fi. A cellular modem would let the device upload on its own. It needs extra hardware, power design, a SIM plan and a rework of the network task. Touches: hardware and `firmware/saferide_cam/`.

### 6. Root CA rotation plan for `certs.h`

The firmware embeds GTS Root R1, GTS Root R4 and GlobalSign Root CA, and never uses insecure TLS. If Convex's certificate chain moves to a root that is not embedded, uploads fail. Decide how roots are tracked, how often `certs.h` is reviewed, and how deployed devices get the new bundle (ties in with OTA).

### 7. Alert channels beyond email and Telegram

SMS reaches phones without Telegram or data, but Indian numbers need DLT sender registration first, and every message costs money. Push notifications from the dashboard app are another option once it is a PWA or mobile app.

### 8. Emergency-contact UI in the dashboard

The backend functions exist (`alerts.contacts`, `addEmailContact`, `addTelegramContact`, `removeContact`, `sendTest`, `deliveries`). The frontend repo needs a screen for them.

### 9. Mobile app as the device's gateway

The rider signs in on the phone app with the account the device is paired to, and the app connects to that device. It forwards telemetry and crash and cancel events to Convex over mobile data with the existing owner functions (`telemetry.ingest`, `events.report`), so crash alerts work away from Wi-Fi. Push notifications to the app can then be an alert channel too (item 7). The backend already counts a crash or cancel that arrives by both paths once (`convex/lib/report.ts`, `duplicate:true`), so nothing changes there. Touches: a new app and firmware (the phone link).

### 10. CAM to UNO cancel wire

A cancel from the phone reaches the CAM, which tells the cloud. The UNO never sees it, so its OLED alert only ends by itself after 10 s. A wire from the CAM to the UNO (CAM U0T to a UNO input) would let the UNO clear its alert. The UNO must not use D10/D11 software serial for it: NeoSWSerial allows one listener and disables interrupts while transmitting, which corrupts GPS on D2. It needs a hardware solution, or a protocol change that keeps the GPS reads safe. Touches: both firmwares and the wiring.

### 11. Upload the next segment after a crash

Only the segment recording at the moment of the crash is uploaded. A crash late in that segment leaves little of the aftermath. Uploading the next segment too would show more, at the cost of another 9 MB per crash and more storage. Touches: `firmware/saferide_cam/clip.cpp`, the clip endpoints (one clip per crash today) and the storage quota.

### 12. Per-device clip cap

Convex's free and Starter plans include 1 GB of file storage. At about 9 MB a clip kept 30 days, that is about 110 clips. Heavy testing with `crash()` (each test crash gets a clip) can fill it. If storage gets tight, cap stored clips per device (for example 20) and delete the oldest, or refuse new ones with a clear error. Touches: `convex/deviceApi.ts`, `convex/crons.ts`, `convex/README.md`.

### 13. _More to come_

---

## Follow-ups

- **Feasibility gate 3a measurement (open):** run the ESP32-CAM with the camera, SD, Wi-Fi + TLS and BLE together and measure flash headroom (at least 15 % of 3 MB free), the smallest free internal block during a TLS handshake (target 30 KB or more), PSRAM free, and fps with and without an upload (target 80 % or more). If a target is missed, bring options back (lower resolution, BLE off while uploading, fewer frame buffers) before changing the architecture.
- **Hardware test of the whole build:** the CAM, its recorder, the UNO to CAM link (a level shifter or divider is not fitted yet), BLE, cloud and clips have not run on the real board. Follow `docs/TEST_PLAN.md` (H1 to H15). Confirm the GPS crash thresholds on a ride-like profile. No MPU-6050 is fitted, so crash detection is GPS deceleration only.
- **Clerk production instance** once a domain exists. The development instance allows 100 users and shows a "Development mode" badge. Moving to production is a key swap.
- **Measure Convex free-plan usage** after a week of direct upload. At the 30 s default one device makes about 86,000 uploads a month (up to ~175,000 function calls) against the 1,000,000 free allowance; lower `interval` toward 10 s only for a few devices.
- **Delete the paused Supabase project** after 30 days, and the `pg_dump` with it.

---

## Done

### Moved to a UNO + ESP32-CAM build, DevKit firmware archived

The hardware is now an Arduino UNO (GPS, OLED, crash detection) plus an AI-Thinker ESP32-CAM (video, BLE, Wi-Fi uplink, crash clip upload). The ESP32 DevKit firmware 2.3.0 moved to `firmware/archive/saferide_esp32_devkit/` as reference. It must never be flashed on the ESP32-CAM (GPIO16 is PSRAM, GPIO21/22 are camera pins). New: UNO firmware 1.3.0 (10 s cancel window, 30 s cooldown, `boot` counter, `utc`, `fix_age_ms`), ESP32-CAM firmware 0.2.0 (`firmware/saferide_cam/`), crash clips in Convex file storage (owner only, 30 days, no video in alerts), device health, and `events.acknowledge`. The firmware compiles. The CAM and its UNO link are not verified on hardware yet (see Follow-ups).

### Several devices per account, forgetting a device, and a verified Bluetooth link

The backend assumed one device per account and an admin handling every unpairing, which left three gaps for the phone app. `devices.list` now returns every owned device (`devices.mine` is unchanged). `devices.release` lets the owner forget a device, and it, like `admin:releaseDevice`, now wipes the old owner's contacts, last position, history and events so the next owner inherits none of it (before, an admin release left them in place). Firmware 2.2.0 adds `prove(<nonce>)`, and `devices.linkChallenge` and `devices.verifyLink` use it to check that a Bluetooth device holds the upload token of the device record the app thinks it is. The phone app still has to call them: show all devices, call `devices.release` from "Forget device", and run the check after Bluetooth pairing.

### Scripts and tests moved from Deno to Node 24

The dev scripts and their tests used Deno, and nothing in this repo was ever deployed on Deno. They now run on Node 24 with native TypeScript (`node scripts/<name>.ts`), and the protocol and migration tests are part of the vitest suite. CI no longer installs Deno, so the repo has one toolchain ahead of Deno's sunset.

### Crash alerts by email and Telegram

A crash that the rider does not cancel within 10 s alerts the device's emergency contacts. Email goes through Resend from `saferide.grk2012.me`, and Telegram through a bot. Each message has a map link. Contacts opt in, can unsubscribe, and get an "all clear" if the crash is cancelled late. The ESP32's cloud telemetry interval is now 30 s by default, with a 10 s minimum.

### ESP32 with direct Convex upload

The Arduino UNO was replaced by an ESP32 (firmware 2.0.0, later 2.3.0, now `firmware/archive/saferide_esp32_devkit/`). The current build is a UNO plus an ESP32-CAM again (see above); the DevKit entry below is history. The device now uploads over Wi-Fi straight to Convex: its latest reading every `interval` seconds (default 5) to `POST /device/telemetry`, and crash and cancel events, in order with retry, to `POST /device/event`. Uploads use per-device tokens (stored only as SHA-256), HTTPS with embedded root CAs, and run in a task on core 0 so GPS parsing is never blocked. The USB JSON-lines protocol and commands are unchanged apart from new `diag` fields and the Wi-Fi/cloud config commands. The device must still be paired by its owner before uploads are accepted, and the same ingest and report code runs on both the device and browser paths, so privacy rules are unchanged. Provisioning is `scripts/provision-esp32.ps1`.

### This repository is now backend and firmware only

The web dashboard, `index.html`, `gps.html` and the GitHub Pages workflow were removed. Convex moved from `frontend/convex/` to `convex/` at the root, with a root `package.json`. The serial protocol parser moved to `scripts/protocol/`. CI is `.github/workflows/test.yml` (pull requests) and `.github/workflows/deploy.yml` (push to `main`, `npx convex deploy`).

### Move the backend from Supabase to Convex

The backend is now Convex (database, functions, crons) with Clerk for sign-in. Convex queries are live, so the dashboard's My device panel updates the moment telemetry arrives. The privacy rules did not change: latest state only by default, opt-in history with retention, no public GPS data, and single-use pairing codes stored only as hashes. Clerk was chosen over Convex Auth because Convex Auth v2 cannot verify the bcrypt password hashes Supabase uses, so copied users could not sign in with their old passwords. Clerk's importer keeps them. The existing data was copied across with the scripts in `scripts/migrate/`, and the Supabase project is paused, not deleted. The Supabase code was removed from the repo.
