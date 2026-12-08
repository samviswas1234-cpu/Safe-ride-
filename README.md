# SafeRide (backend and firmware)

For a safer future.

SafeRide is a **prototype**. It is not a certified vehicle safety or emergency-response device. Do not use it while riding. GPS can be inaccurate, delayed, or unavailable, so always check the fix age.

This repository holds the **Arduino UNO and ESP32-CAM firmware**, the **Convex backend** (Clerk for sign-in), and the device and migration scripts. The web dashboard lives in a separate frontend repository and talks to this backend through the Convex functions documented in [`convex/README.md`](convex/README.md).

## What it does

The current hardware is an **Arduino UNO** and an **AI-Thinker ESP32-CAM**:

- The UNO reads a NEO-6M GPS module, shows status on an SSD1306 OLED, detects crashes from sudden deceleration (GPS only, no MPU-6050 is fitted), and prints one JSON line per second.
- The ESP32-CAM records video to its 16 GB FAT32 microSD card in 30 s segments. It receives the UNO's lines over one serial wire, talks to the rider's phone over Bluetooth, and uploads readings, crash events and the crash clip to Convex over the phone's hotspot. The rider switches the hotspot on by hand. Clips are visible to the owner only, kept 30 days, and never sent in alerts.

**Status.** Both firmwares compile (UNO 1.3.0, ESP32-CAM 0.2.0). Nothing on the ESP32-CAM, and no UNO to CAM link, is verified on hardware yet. See `docs/TEST_PLAN.md`.

If the rider does not cancel a crash within 10 s, Convex alerts the device's emergency contacts by email and Telegram, with a map link to the crash location. Contacts must opt in first.

The earlier ESP32 DevKit firmware is kept in `firmware/archive/` as reference only. Never flash it onto the ESP32-CAM: the pins clash.

## Data path

```
NEO-6M GPS -> Arduino UNO -> serial (JSON lines) -> ESP32-CAM -> microSD (30 s video segments)
                                                                          -> Bluetooth LE -> phone app -> Convex
                                                                          -> Wi-Fi (phone hotspot), HTTPS -> Convex (/device/telemetry, /device/event)
```

The signed-in app reads the same data through live Convex queries, and can forward the lines it receives itself with `telemetry.ingest` and `events.report`. A crash that arrives by both paths is stored once.

## Repository layout

| Path | Contents |
| --- | --- |
| `firmware/saferide_uno/` | Arduino UNO sketch 1.3.0 (GPS, crash detection, OLED), wiring and setup notes |
| `firmware/saferide_cam/` | ESP32-CAM firmware 0.2.0 (recorder, UNO link, BLE, cloud upload, crash clips), wiring and setup notes |
| `firmware/archive/` | Earlier ESP32 DevKit firmware 2.3.0, kept as reference. Never flash it on the ESP32-CAM |
| `convex/` | Backend: schema, functions, HTTP endpoints, crons and tests |
| `scripts/` | Device test, provisioning and account setup scripts |
| `scripts/protocol/` | The serial protocol types and parser (shared contract with the frontend), with tests |
| `scripts/migrate/` | One-off copy of the old Supabase data into Convex |
| `docs/` | `ARCHITECTURE.md` (system design), `TEST_PLAN.md` (test checklist), `FUTURE_CHANGES.md` (planned work) |

## Quick start

### Backend

Needs Node 24 or newer. The scripts in `scripts/` run directly with `node scripts/<name>.ts`.

```bash
npm install
npx convex dev          # first run: log in and create the project
npm test                # Convex tests (vitest + convex-test)
npm run typecheck
```

See [`convex/README.md`](convex/README.md) for Clerk setup, pairing codes, upload tokens, and the function contracts.

### Firmware

See [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md) for the UNO's wiring, libraries, build and upload, and [`firmware/saferide_cam/README.md`](firmware/saferide_cam/README.md) for the ESP32-CAM's wiring (external 5 V supply of 2 A or more, level shifting on the UNO line), flashing and commands. Provisioning an upload token over USB targets the CAM by default:

```powershell
pwsh scripts/provision-esp32.ps1 -Port COM5 -DeviceCode SR-DEMO-001
```

Use `-Board devkit` only for the archived DevKit firmware. The rider's hotspot name and password are handed over later from the phone app over Bluetooth, or with `-Ssid` over USB.

The device's owner must also pair it with a claim code. Until then, uploads are refused.

### Tests

```bash
npm test && npm run typecheck
```

`npm test` runs the Convex tests and the protocol and migration tests together. `npm run typecheck` covers `convex/` and `scripts/`.

[`docs/TEST_PLAN.md`](docs/TEST_PLAN.md) covers the hardware, firmware and backend checks.

## CI and deploy

- `.github/workflows/test.yml`, on every pull request: typecheck and `npm test` (Convex, protocol and migration tests) on Node 24.
- `.github/workflows/deploy.yml`, on every push to `main`: runs `npx convex deploy` with the `CONVEX_DEPLOY_KEY` secret.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): system design, serial protocol, safety notes
- [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md): end-to-end test checklist
- [`docs/FUTURE_CHANGES.md`](docs/FUTURE_CHANGES.md): planned work
- [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md): UNO firmware setup
- [`firmware/saferide_cam/README.md`](firmware/saferide_cam/README.md): ESP32-CAM firmware setup
- [`firmware/archive/README.md`](firmware/archive/README.md): archived ESP32 DevKit firmware
- [`convex/README.md`](convex/README.md): backend setup and contracts
- [`scripts/migrate/README.md`](scripts/migrate/README.md): one-off Supabase data copy
