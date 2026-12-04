# SafeRide backend (Convex + Clerk)

The backend for device pairing, telemetry and crash events. Data arrives in two ways:

- **From the ESP32 directly.** It posts over HTTPS to the endpoints in `http.ts`, using a per-device upload token.
- **From the signed-in dashboard.** It reads the device over Web Serial and calls `telemetry.ingest` and `events.report`.

Both paths run the same validation and storage code. The dashboard (in the frontend repo) reads everything through the live queries below.

## What lives here

| File | Contents |
| --- | --- |
| `schema.ts` | Tables: `devices`, `deviceStatus`, `gpsReadings`, `emergencyEvents`, `claimCodes`, `deviceTokens`, `pairingAttempts`, `legacyImport` |
| `devices.ts` | `mine`, `status`, `claim`, `updateSettings`, `issueUploadToken`, `revokeUploadTokens` |
| `http.ts` | Device upload endpoints `POST /device/telemetry` and `POST /device/event` |
| `deviceApi.ts` | Internal mutations behind those endpoints |
| `telemetry.ts` | `ingest`, `history` |
| `events.ts` | `report`, `recent` |
| `admin.ts` | Internal functions for the project owner (create devices, issue pairing codes and upload tokens) |
| `crons.ts` | Daily history prune, hourly cleanup of pairing attempts and old codes |
| `migrations.ts` | One-off import of the old Supabase data (see `scripts/migrate/README.md`) |
| `lib/` | Shared logic: validation, hashing, claim, ingest, report, device tokens |
| `auth.config.ts` | Tells Convex to trust Clerk-issued tokens |
| `*.test.ts` | Tests (convex-test + vitest) |

Users live in Clerk. A device owner is the Clerk user id.

## Setup

1. Install dependencies and start a dev deployment from the repo root. The first run opens a browser to log in and create the project. It also writes `CONVEX_DEPLOYMENT` and `CONVEX_URL` to `.env.local`.
   ```
   npm install
   npx convex dev
   ```
2. Create a Clerk application. Sign-in method: email and password, with email verification by code. Turn on the **Convex** integration and copy the Frontend API URL.
3. Give Convex that URL:
   ```
   npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-app>.clerk.accounts.dev
   ```
4. Add `CONVEX_SITE_URL` (the deployment's `https://<name>.convex.site` address, shown in the Convex dashboard) to `.env.local`. The ESP32 provisioning script reads it from there. Never commit `.env.local`.
5. The frontend repo needs the deployment URL and the Clerk publishable key. Its own README covers that.

Clerk's development instance allows up to 100 users and shows a "Development mode" badge. A production instance needs a domain you own.

## Issue a pairing code

Run these from the repo root. Add `--prod` to target the production deployment.

```
npx convex run admin:createDevice '{"deviceCode":"SR-DEMO-001","displayName":"SafeRide classroom prototype"}'
npx convex run admin:issueClaimCode '{"deviceCode":"SR-DEMO-001"}'
```

`issueClaimCode` prints the 32-character code once. Only its SHA-256 hash is stored. The code is single use and expires after 7 days. Pass `"ttlMinutes"` to change that. It refuses devices that are already linked or inactive. Never commit codes.

Other admin functions: `admin:setDeviceActive '{"deviceCode":"...","isActive":false}'` and `admin:releaseDevice '{"deviceCode":"..."}'`. `releaseDevice` unlinks a device so it can be paired again, and revokes its upload tokens.

## Device upload tokens (ESP32)

The ESP32 authenticates with an upload token: 32 random bytes as 64 lowercase hex characters. Only its SHA-256 hash is stored. A device has one live token at a time, and issuing a new one revokes the old one.

```
npx convex run admin:issueDeviceToken '{"deviceCode":"SR-DEMO-001"}'
npx convex run admin:revokeDeviceTokens '{"deviceCode":"SR-DEMO-001"}'
```

`scripts/provision-esp32.ps1` issues a token and writes it to the device over USB without printing it. Owners can do the same from the dashboard with `devices.issueUploadToken` and `devices.revokeUploadTokens`.

A token can be issued before the device is paired. Uploads are refused with 403 until the device is linked to an account. They are then stored for that account, exactly as if the owner had sent them.

### HTTP endpoints

Base URL: the deployment's `.convex.site` address.

| Endpoint | Body | Success |
| --- | --- | --- |
| `POST /device/telemetry` | one firmware `gps` line | `{success:true, received_at, fix, stored_history}` |
| `POST /device/event` | one firmware `event` line | `{success:true, event_id}` |

Every request needs the headers `Authorization: Bearer <token>` and `Content-Type: application/json`. Bodies over 2 KB are refused. The response is JSON in the same `{success, error}` shape as the mutations:

| Status | Meaning | What the firmware does |
| --- | --- | --- |
| 200 | Stored | |
| 400 | Invalid body (the same validation errors as below) | Drops it |
| 401 | `Invalid device token.` (missing, malformed, unknown or revoked) | Backs off |
| 403 | `This device is inactive.` or `This device is not linked to an account yet.` | Backs off |
| 413 | `Request body is too large.` | Drops it |
| 429 | `Too many requests.` (telemetry more than once a second per device; events are not limited) | Retries later |

The server stamps the arrival time as the reading's time. The firmware therefore never queues old telemetry; it only retries events.

## Function contracts

Public functions need a signed-in Clerk user. Mutations never throw for expected problems. They return `{success:false, error:"..."}` or `{success:true, ...}`. Queries return `null` or `[]` for signed-out callers and for devices the caller does not own.

| Function | Args | Returns | Errors |
| --- | --- | --- | --- |
| `devices.mine` (query) | none | `{id, display_name, store_history, history_retention_days}` or `null` | none |
| `devices.status` (query) | `deviceId` | `{fix, latitude, longitude, speed_kmph, satellites, hdop, fix_age_ms, firmware_version, received_at}` or `null` | none |
| `devices.claim` (mutation) | `code` (32 hex characters, case and spaces ignored) | `{success:true, device_id, display_name}` | `Sign in first.`, `Too many failed attempts. Wait 15 minutes and try again.`, `Enter the 32-character pairing code.`, `Pairing code is invalid, expired, or already used.`, `This device is already linked to an account or is inactive. Contact the project owner.` |
| `devices.updateSettings` (mutation) | `deviceId`, `storeHistory?`, `historyRetentionDays?` | `{success:true}` | `Sign in first.`, `Device not found.`, `Retention must be a whole number of days from 1 to 90.` |
| `telemetry.ingest` (mutation) | `deviceId`, `telemetry` (one firmware `gps` line), `capturedAt?` (ms) | `{success:true, received_at, fix, stored_history}` | `Sign in first.`, `Device not found.`, `This device is inactive.`, `Reading is too old to store.`, plus the validation errors below |
| `telemetry.history` (query) | `deviceId`, `limit?` (1-200, default 50) | newest first: `{id, latitude, longitude, speed_kmph, satellites, hdop, fix_age_ms, recorded_at}` | none |
| `events.report` (mutation) | `deviceId`, `event` (one firmware `event` line) | `{success:true, event_id}` | `Sign in first.`, `Device not found.`, `This device is inactive.`, `No matching crash to cancel.`, plus the validation errors below |
| `events.recent` (query) | `deviceId`, `limit?` (1-50, default 10) | newest first: `{id, event_type, event_status, source, device_event_id, latitude, longitude, speed_before, speed_after, peak_g, cancelled_at, created_at}` | none |

Notes:
- Failed pairing attempts are counted per user: at most 5 per 15 minutes. After that, even the right code is refused. "Already linked or inactive" does not count as a failure and leaves the code usable.
- Telemetry: only `type:"gps"` is accepted. Simulated readings (`sim:true`) are refused. A fix older than 2000 ms is stored as `fix:false` with no coordinates. A reading whose `capturedAt` is more than 5 s old is refused, so a queued reading replayed after a reconnect never looks current. Validation errors include `telemetry must be an object.`, `Only telemetry of type "gps" is accepted.`, `Simulated readings are not stored.`, `fix must be true or false.`, `Invalid lat.` and `Invalid lon.`.
- Events: a crash is stored as `detected`, or as `test` when its source is `simulated`. `crash_cancelled` cancels the newest open crash with the same device event id. Validation errors include `event must be an object.`, `Only events of type "event" are accepted.`, `id must be an integer from 0 to 65535.` and `Invalid source.`.
- The latest state is kept in `deviceStatus`, one row per device, overwritten on every line. Its `received_at` is the last contact time.

## History and retention

Off by default. The owner turns it on with `devices.updateSettings` (the dashboard's My device panel does this) and picks 1 to 90 days (default 7). Valid fixes are then appended to `gpsReadings`. Old rows are removed in two ways:

- On each insert, up to 20 rows past retention are deleted.
- The daily cron deletes the rest, in pages, so lowering retention from 90 to 1 day clears the backlog.

## Privacy

- Default: only the latest state is kept. No location history.
- Every public query and mutation checks that the caller owns the device. Convex has no row-level security, so this check is in the code.
- No public data. Nothing here is readable without signing in as the owner.
- Pairing codes are stored only as SHA-256 hashes. Failed attempts are deleted after a day. Expired codes, and codes used more than 30 days ago, are deleted by the hourly cron.
- `admin:*` and `deviceApi:*` functions are internal and cannot be called from a browser.
- Upload tokens are stored only as SHA-256 hashes, and the firmware never prints them. A token only lets a device add data to its owner's account. It cannot read anything.

## Crons

| Job | When (UTC) | What |
| --- | --- | --- |
| `prune history` | daily, 03:00 | Delete `gpsReadings` past each device's retention. Reschedules itself while more remain. |
| `prune attempts and claim codes` | hourly, minute 17 | Delete `pairingAttempts` older than 1 day, and claim codes expired or used more than 30 days ago. |

## Tests

```
npm test
npm run typecheck
```

Tests run in vitest with `convex-test`. They cover:
- pairing: rate limit, reuse, expiry;
- ingest, events and settings;
- owner-only queries;
- the device HTTP endpoints and upload tokens;
- the crons and the migration import.

## Deploy

CI does it. On every push to `main`, `.github/workflows/deploy.yml` runs the tests and then `npx convex deploy` with the `CONVEX_DEPLOY_KEY` repository secret. To deploy by hand, run `npx convex deploy` from the repo root with a production deploy key set in the environment.
