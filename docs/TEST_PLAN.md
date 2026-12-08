# SafeRide test plan

This checklist turns section 7 of `docs/ARCHITECTURE.md` into steps you can tick off. It runs in stages per board: UNO, CAM recorder, CAM link/BLE/cloud/clip, then backend.

SafeRide is a prototype. It is not a certified safety device. Do not use it while riding.

**Rules for every hardware test**

- Use a Convex **dev** deployment and a Clerk development instance. Never production.
- Point every emergency contact at a test address (a mailbox or Telegram chat you own). No real alert goes out.
- Close the Serial Monitor before running scripts. Only one program can hold a port.
- Never flash `firmware/archive/saferide_esp32_devkit/` on the ESP32-CAM.
- Nothing on the CAM and no UNO to CAM link is verified yet. Treat every CAM case as unproven until ticked.

This repository holds the backend and firmware only. Dashboard and phone app checks belong to their own repositories.

## Stage 0: Wiring and power (before any power-up)

- [ ] UNO and CAM share a common ground with the GPS and OLED.
- [ ] CAM 5V comes from the external supply (2 A or more), not the UNO 3.3 V pin.
- [ ] A 1 k / 2 k divider or a 5 V to 3.3 V shifter sits between UNO D1 and the CAM receive pin (U0R/GPIO3, or GPIO13). The board has none fitted today.
- [ ] UNO D10/D11 are not connected to the CAM.
- [ ] The microSD card is FAT32.
- [ ] Voltage markings of the GPS and OLED are checked, not guessed.
- [ ] D1 is unplugged from the CAM while uploading the UNO sketch. The CAM wire is unplugged from GPIO3 while flashing the CAM.

## Stage 1: UNO

Build: `arduino-cli compile --fqbn arduino:avr:uno firmware/saferide_uno`. Record flash and RAM use (README: 25 502 bytes flash, 1 180 bytes RAM).

| # | Test | Pass when |
|---|---|---|
| H1 | Boot over USB at 115200 | `boot` status line, `fw` 1.3.0, `boot` counter goes up on each reset |
| H2 | GPS outdoors | `fix:true`, `utc` present, `satellites` 5 or more |

- [ ] `help()`, `status()` and `diag()` each answer with an `ack`. `diag` shows `imu:"none"` and `free_ram` about 350 or more.
- [ ] Indoors, `gps` lines show `fix:false` and `utc:null`, not a stale position.
- [ ] No bytes from the GPS: `no_gps_data` appears after 5 s.
- [ ] OLED shows `Sats:<used>/<in view>`. Unplug it: `oled_lost`, serial keeps running. Replug: `oled_recovered`.
- [ ] `sim(40)`, wait two reports, `sim(0)`: one `crash` with `source:"simulated"`, with `boot` and `id`. Simulated lines carry `sim:true`.
- [ ] `crash()` then `cancel()` within 10 s: `crash` then `crash_cancelled` with the same `id` and `boot`, and the OLED alert clears.
- [ ] `crash()` then wait 10 s: the OLED alert ends by itself. `cancel()` now answers `no active crash`.
- [ ] A second detected crash within 30 s is not reported (cooldown). `crash()` still works.
- [ ] A crash with a fix older than 5 min prints `lat`/`lon` as `null` and keeps `fix_age_ms` (use a covered antenna and a simulated stop).
- [ ] GPS keeps updating while the CAM is attached to D1 and while lines print (no corrupted sentences: `gps_bad` stays at 0 or near it).

## Stage 2: CAM recorder (no UNO, no Wi-Fi)

Build: `arduino-cli compile --fqbn "esp32:esp32:esp32cam:PartitionScheme=huge_app" firmware/saferide_cam` (use the `subst` workaround in the CAM README). Disconnect the UNO wire.

| # | Test | Pass when |
|---|---|---|
| H3 | CAM boot, no UNO, no Wi-Fi | `sd_ok`, then `rec_segment` every 30 s plus or minus 1 s. The AVI plays at the right speed in VLC |
| H4 | Power pulled mid-segment | Next boot repairs the file (it plays) or moves it to `/rec/broken` |
| H5 | Card removed and reinserted | `sd_missing`, then `sd_ok` and recording resumes without a reset |
| H6 | Fill the card (use a nearly full card) | Oldest `/rec` files are deleted, `/events` is kept |

- [ ] The boot line shows `cam_ok` and the reset reason. Cover or unplug the camera: `cam_error`, retry every 5 s.
- [ ] Segments are about 9 MB and about 10 fps (`rec_segment` shows `bytes`, `frames`, `fps`).
- [ ] Recording does not wait for the UNO, Wi-Fi or BLE.
- [ ] The first free-space check does not cause a visible gap in the video.
- [ ] Segment numbers continue after a reboot (no overwrite).
- [ ] Feasibility gate 3a (open): with camera, SD, Wi-Fi + TLS to the `.convex.site` host and BLE advertising all running, record flash use (at least 15 % of 3 MB free), `heap_int` and `heap_blk` during a TLS handshake (target 30 KB or more minimum free), PSRAM free, and fps with and without an upload (target 80 % or more). If a target is missed, stop and bring options back.

## Stage 3: CAM link, BLE, cloud and clip

Provision with `pwsh scripts/provision-esp32.ps1 -Board cam -Port COMx -DeviceCode SR-DEMO-001` (token, url, `cloud on`). Create the device and pairing code with `convex/README.md` first.

| # | Test | Pass when |
|---|---|---|
| H7 | UNO to CAM link | CAM `diag.uno_link:true`. Unplugging the UNO gives `uno_link_lost` while recording continues |
| H8 | BLE pairing | Bond only inside 120 s. `prove()` passes `devices.verifyLink`. `ssid`/`pass` are accepted only when bonded and never echoed |
| H9 | Hotspot | After the hand-over, `wifi` connects when the hotspot is on, `cloud` is `ready`, `last_http` 200 |
| H10 | `crash()` on the UNO (USB) | One `test` event on the server (phone and CAM paths deduplicated). The clip appears. `clipUrl` plays for the owner and is null for another account |
| H11 | Crash with the hotspot off, CAM rebooted, hotspot on | The clip uploads after reconnect |
| H12 | `cancel` over BLE within 10 s | Event `cancelled` or `test`. Nobody is alerted |
| H13 | Real-source crash via `curl` with `fix_age_ms` 600000 | The alert says the position is old |
| H14 | `devices.release` | Clips are deleted from storage |
| H15 | Brownout check | 30 minutes with Wi-Fi uploads: no `reset:"brownout"` |

- [ ] `config` shows `ssid`, `url`, `cloud`, `interval`, `token_set` and `pass_set`, and never the password or token.
- [ ] `token` and `url` are refused over BLE. `crash` over BLE answers `ok:false "crash() runs on the UNO"`.
- [ ] Without an `ssid`, `diag.wifi` is `no_ssid` and the CAM waits.
- [ ] Before the device is paired, uploads get 403. After pairing, `uploads_ok` rises.
- [ ] A crash and its cancel arrive in order in `emergencyEvents`, with `boot` set.
- [ ] `clips` lists `clip_waiting`, `clip_uploading`, `clip_saved`. A second upload of the same crash gets 409 and ends as `saved`.
- [ ] Power-cycle the CAM with a clip waiting: it resumes after boot.
- [ ] Wi-Fi off during a crash: the event retries for about 10 minutes, then drops. The clip stays on the card.
- [ ] Revoke the token: `last_http` 401, `cloud` `auth_failed`. Reissue and re-provision to recover.
- [ ] CAM health shows up in `devices.status` (`cam_state`, `sd_state`, `sd_free_mb`, `uno_link`, `health_at`).
- [ ] fps stays near the no-network value during an upload.

## Stage 4: Backend (Convex + Clerk)

Dev deployment and a Clerk development instance. Run from the repository root.

**Automated**

- [ ] `npm test` and `npm run typecheck` pass (Convex, protocol and migration tests). The protocol tests parse 1.3.0 lines and still parse 1.0.0, 1.2.0 and ESP32 2.3.0 lines.
- [ ] Start a dev deployment (`npx convex dev`) and set `CLERK_JWT_ISSUER_DOMAIN`. See `convex/README.md`.

**Pairing and endpoints**

- [ ] Sign in through Clerk. Pair the device with its code. It appears under `devices.mine` and `devices.list`.
- [ ] A wrong, expired or reused code gives a readable error. Five wrong codes then a sixth gives "Too many failed attempts. Wait 15 minutes and try again."
- [ ] Invalid body to `POST /device/telemetry` (for example `fix:true` with lat 200): 400, nothing written. Body over 2 KB: 413. Two posts under 1 s apart: second gets 429. No token or a wrong token: 401.
- [ ] A 1.3.0 `gps` line with `utc` is accepted. A bad `utc` is refused.
- [ ] History: readings appear only after the owner turns it on.

**Events and alerts**

- [ ] A crash with `boot` is stored once when sent twice. The same `id` with a different `boot` is a new crash. A cancel with `boot` cancels the matching crash.
- [ ] Set the alert env vars and run `scripts/setup-telegram-webhook.ts`. Add an email and a Telegram test contact. Confirm each opts in.
- [ ] `alerts.sendTest` reaches both. A second test within a minute is refused.
- [ ] A real crash (`curl` with the device token, source `gps_decel`), not cancelled: both contacts get the alert about 15 s later. Cancelled within 10 s: nothing. Cancelled later: "cancelled" follow-up.
- [ ] A stale fix (`fix_age_ms` over 2 minutes) shows "last known position, N min before the crash". The alert uses `utc` as the time when present.
- [ ] No alert contains a clip or a link to one.
- [ ] `events.acknowledge` sets `acknowledged_at` once. Calling it again returns the first time.

**Clips and health**

- [ ] `POST /device/clip-url` works only for the device's own crash, at most 7 days old, with no clip. A second one within 10 s gets 429. Another device's token gets nothing.
- [ ] `POST /device/clip` with the wrong size deletes the file. A second clip for the same crash gets 409.
- [ ] `events.clipUrl` returns a URL for the owner and `null` for another account. `events.deleteClip` removes it, the event stays.
- [ ] `crons.pruneClips` deletes a clip older than 30 days. `crons.pruneOrphanClips` deletes an unattached upload older than 2 hours.
- [ ] `devices.release` deletes the clips and the events, and the contacts, position and history, so the next owner sees none of it.
- [ ] `POST /device/health` is validated and rate limited (1 per 10 s).
- [ ] Storage use is under the 1 GB limit after testing. Delete test clips with `events.deleteClip`.

**Other**

- [ ] Pair two devices to one account: `devices.list` returns both and `devices.status` works for each.
- [ ] Bluetooth link check: `devices.linkChallenge`, `prove(<nonce>)` over BLE, `devices.verifyLink` returns `verified:true`. A board of another device record, or a reused proof, is refused.
- [ ] Optional browser path: forward a serial line through `telemetry.ingest` and `events.report` and confirm the same result as the direct upload.

## Stage 5: Recovery checks

- [ ] GPS signal lost: "no fix" is reported, not a stale fix.
- [ ] Malformed serial input (`hello`, `{"type":"gps"`) sent to the protocol parser in `scripts/protocol/` is ignored. A line over 512 characters is discarded and the next valid line still works.
- [ ] Unplug the UNO from the CAM, then plug it back in: `uno_link_lost`, then `uno_link_ok`.
- [ ] Power-cycle the CAM with the hotspot on: it reconnects and uploads without re-provisioning (settings persist in NVS).
- [ ] Power-cycle the UNO: `boot` counter goes up, GPS resumes.
- [ ] Serial port already in use: the script reports a readable error.

## Sign-off

- [ ] Stage 1 passed on the UNO used for the demonstration.
- [ ] Stages 2 and 3 passed on the ESP32-CAM, or are marked **not verified**. Gate 3a numbers are recorded.
- [ ] Stage 4 passed from the repository root and on a dev deployment.
- [ ] Dashboard and app checks were run in their own repositories, or are marked not applicable.
- [ ] Safety notes from `docs/ARCHITECTURE.md` section 6 were shown to every tester.
