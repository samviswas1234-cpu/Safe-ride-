# SafeRide (backend and firmware)

For a safer future.

SafeRide is a **prototype**. It is not a certified vehicle safety or emergency-response device. Do not use it while riding. GPS can be inaccurate, delayed, or unavailable, so always check the fix age.

This repository holds the **ESP32 firmware**, the **Convex backend** (Clerk for sign-in), and the device and migration scripts. The web dashboard lives in a separate frontend repository and talks to this backend through the Convex functions documented in [`convex/README.md`](convex/README.md).

## What it does

An ESP32 reads a NEO-6M GPS module and an optional MPU-6050. It detects crashes from sudden deceleration and prints one JSON line per reading over USB. When Wi-Fi and cloud upload are configured, it also posts its latest reading every 30 s (configurable, 10 s minimum), and every crash event, straight to Convex over HTTPS.

If the rider does not cancel a crash within 10 s, Convex alerts the device's emergency contacts by email and Telegram, with a map link to the crash location. Contacts must opt in first.

## Data path

```
NEO-6M GPS (+ MPU-6050) -> ESP32 -> Wi-Fi, HTTPS -> Convex HTTP endpoint (/device/telemetry, /device/event)
                                                  -> deviceStatus (and gpsReadings only if history is on), emergencyEvents
                                 -> USB serial (JSON lines) -> dashboard over Web Serial, or the scripts here
```

The signed-in dashboard reads the same data through live Convex queries. The browser can still forward serial lines itself with `telemetry.ingest` and `events.report`.

## Repository layout

| Path | Contents |
| --- | --- |
| `firmware/saferide_esp32/` | ESP32 sketch, TLS roots, wiring and setup notes |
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

See [`firmware/saferide_esp32/README.md`](firmware/saferide_esp32/README.md) for wiring, libraries, build and upload. Then provision Wi-Fi and an upload token over USB:

```powershell
pwsh scripts/provision-esp32.ps1 -Port COM5 -DeviceCode SR-DEMO-001 -Ssid "MyNetwork"
```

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
- [`firmware/saferide_esp32/README.md`](firmware/saferide_esp32/README.md): firmware setup
- [`convex/README.md`](convex/README.md): backend setup and contracts
- [`scripts/migrate/README.md`](scripts/migrate/README.md): one-off Supabase data copy
