# SafeRide

For a safer future.

SafeRide is a **prototype**. It is not a certified vehicle safety or emergency-response device. Do not use it while riding. A passenger or stationary operator should handle the dashboard. GPS can be inaccurate, delayed, or unavailable, so always check the fix age.

## What it does

An Arduino UNO reads a NEO-6M GPS module and prints one JSON line per reading over USB. A browser dashboard reads that serial stream with Web Serial and shows the latest valid position on a map. Supabase is the backend for optional forwarding and device pairing.

## Data path

From `docs/ARCHITECTURE.md` section 9:

```
NEO-6M GPS -> Arduino UNO -> USB cable -> Laptop -> Browser Web Serial API -> SafeRide Dashboard -> Map and telemetry display
```

Optional, opt-in path once the backend stages are complete:

```
Dashboard -> Supabase edge function (ingest-telemetry) -> device_status (and gps_readings only if store_history is on)
```

## Repository layout

| Path | Contents |
| --- | --- |
| `firmware/` | Arduino UNO sketch (`saferide_uno/`) and its setup notes |
| `frontend/` | Vite + React + TypeScript dashboard (Web Serial, Leaflet map) |
| `supabase/` | Backend: migrations, edge functions (`claim-device`, `ingest-telemetry`), tests |
| `docs/` | `ARCHITECTURE.md` (system design), `TEST_PLAN.md` (test checklist), `FUTURE_CHANGES.md` (planned work) |
| `gps.html` | Standalone live GPS console (Web Serial + Leaflet). Works today, no build step. |
| `index.html` | Legacy static site, links to `gps.html`. The `frontend/` app will replace both. |

## Quick start

### Firmware

See [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md) for board selection, libraries, and upload steps.

### Live GPS console (works now)

Open `gps.html` from the published GitHub Pages site (or `localhost`) in desktop Chrome or Edge, click **Connect Arduino**, and pick the UNO's serial port. It reads the firmware's JSON lines directly and stores nothing.

### Dashboard (frontend, in progress)

Requirements: desktop **Chrome or Edge** (Web Serial is not available in other browsers). Serve over HTTPS or use `localhost`.

```bash
cd frontend
npm install
npm run dev
```

Copy `frontend/.env.example` to `frontend/.env.local` and fill in your own Supabase URL and publishable key. Do not commit real keys. The dashboard works without them; only forwarding needs them.

### Backend (Supabase)

See [`supabase/README.md`](supabase/README.md) for migrations, function deployment, and the claim-code workflow.

### Testing

Follow [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md). It covers hardware, firmware, browser, map, recovery, and backend checks.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): system design, serial protocol, safety notes
- [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md): end-to-end test checklist
- [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md): firmware setup
- [`supabase/README.md`](supabase/README.md): backend setup
