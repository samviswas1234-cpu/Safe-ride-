# SafeRide

For a safer future.

SafeRide is a **prototype**. It is not a certified vehicle safety or emergency-response device. Do not use it while riding. A passenger or stationary operator should handle the dashboard. GPS can be inaccurate, delayed, or unavailable, so always check the fix age.

## What it does

An Arduino UNO reads a NEO-6M GPS module and prints one JSON line per reading over USB. A browser dashboard reads that serial stream with Web Serial and shows the latest valid position on a map. Convex (with Clerk for sign-in) is the optional backend for forwarding and device pairing.

## Data path

From `docs/ARCHITECTURE.md` section 9:

```
NEO-6M GPS -> Arduino UNO -> USB cable -> Laptop -> Browser Web Serial API -> SafeRide Dashboard -> Map and telemetry display
```

Optional, opt-in path:

```
Dashboard -> Convex (telemetry.ingest, every 5 s) -> deviceStatus (and gpsReadings only if history is on)
```

## Repository layout

| Path | Contents |
| --- | --- |
| `firmware/` | Arduino UNO sketch (`saferide_uno/`) and its setup notes |
| `frontend/` | Vite + React + TypeScript dashboard (Web Serial, Leaflet map) |
| `frontend/convex/` | Backend: Convex schema, functions, crons and tests (Clerk for sign-in) |
| `scripts/` | Device test and setup scripts; `scripts/migrate/` is the one-off Supabase data copy |
| `docs/` | `ARCHITECTURE.md` (system design), `TEST_PLAN.md` (test checklist), `FUTURE_CHANGES.md` (planned work) |
| `gps.html` | Standalone live GPS console (Web Serial + Leaflet). Works today, no build step. |
| `index.html` | Landing page, links to `gps.html` and the dashboard. No backend code. |

## Site layout

GitHub Pages publishes one site, built by `.github/workflows/pages.yml`:

| URL | What |
| --- | --- |
| `/` | Landing page (`index.html`) |
| `/gps.html` | Standalone live GPS console |
| `/app/` | The dashboard (`frontend/`, built with Vite) |

## Quick start

### Firmware

See [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md) for board selection, libraries, and upload steps.

### Live GPS console (works now)

Open `gps.html` from the published GitHub Pages site (or `localhost`) in desktop Chrome or Edge, click **Connect Arduino**, and pick the UNO's serial port. It reads the firmware's JSON lines directly and stores nothing.

### Dashboard (frontend)

Requirements: desktop **Chrome or Edge** (Web Serial is not available in other browsers). Serve over HTTPS or use `localhost`.

```bash
cd frontend
npm install
npm run dev
```

Copy `frontend/.env.example` to `frontend/.env.local` and fill in your Convex URL and Clerk publishable key. Do not commit real keys. The dashboard works without them; only sign-in, pairing and forwarding need them.

### Backend (Convex + Clerk)

See [`frontend/convex/README.md`](frontend/convex/README.md) for setup, issuing pairing codes, and the function contracts. To copy data from the old Supabase project once, see [`scripts/migrate/README.md`](scripts/migrate/README.md).

### Testing

Follow [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md). It covers hardware, firmware, browser, map, recovery, and backend checks.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): system design, serial protocol, safety notes
- [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md): end-to-end test checklist
- [`firmware/saferide_uno/README.md`](firmware/saferide_uno/README.md): firmware setup
- [`frontend/convex/README.md`](frontend/convex/README.md): backend setup
- [`scripts/migrate/README.md`](scripts/migrate/README.md): one-off Supabase data copy
