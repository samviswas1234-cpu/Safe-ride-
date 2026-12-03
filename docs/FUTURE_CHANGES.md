# SafeRide: Future Changes

Planned changes that are **not** part of the current build. Each entry says what changes, why, and what it touches. Add new items at the end of "Planned".

---

## Planned

### 1. Move the backend from Supabase to Convex

**What:** Replace Supabase (Postgres tables, Edge Functions, Auth) with Convex.

**Why:** Convex queries are live by default, so the dashboard would update the moment new telemetry arrives instead of polling or re-fetching.

**What it touches:**

| Today (Supabase) | Convex equivalent |
|---|---|
| Tables in `supabase/migrations/` (`devices`, `device_status`, `device_claim_codes`, `pairing_attempts`, `gps_readings`) | `convex/schema.ts` with `defineSchema` / `defineTable` and indexes |
| Row-level security policies (owner can read own device) | Ownership checks inside each query/mutation using the signed-in user's identity |
| `claim-device` Edge Function | A `mutation` (code hashing, single-use, 5-failures-per-15-min rate limit, inactive-device check) |
| `ingest-telemetry` Edge Function | A `mutation` called from the browser (same validation, stale-fix downgrade, opt-in history) |
| History pruning on each insert | A scheduled function or cron that deletes `gps_readings` past each device's retention window |
| Supabase Auth (email + password) | Convex Auth or a third-party auth provider (decide which) |
| `supabase-js` in `frontend/src/lib/supabase.ts` | `convex/react` client (`useQuery`, `useMutation`) |
| Deno tests in `supabase/tests/` | Tests for the Convex functions |

**Must stay the same:** the serial protocol, firmware, and privacy rules in `docs/ARCHITECTURE.md` (latest state only by default, history opt-in with retention, no public GPS data). Pairing codes stay 32 hex characters and are stored only as hashes.

**Migration notes:**
- Export existing users, devices and claim codes from Supabase and import them into Convex. Users will probably need to sign in again or reset their password, depending on the auth choice.
- Run both backends side by side until the frontend is switched over, then remove `supabase/` and delete the Supabase project.
- Update `docs/ARCHITECTURE.md`, `README.md` and `docs/TEST_PLAN.md` (Stage 6).

### 2. _More to come_

---

## Known follow-ups from the 2.0 rewrite

These already came up while building and deploying the current version:

- **Frontend:** build the sign-in, pairing (claim-code entry) and opt-in "send to cloud" screens. Wire `forwardTelemetry` to `ingest-telemetry`.
- **Retire the legacy site:** remove the root `index.html` once `frontend/` replaces it. Collapse the three GitHub Pages workflows in `.github/workflows/` into one that builds and publishes `frontend/`.
- **JWT setting check:** both live functions have "Verify JWT with legacy secret" switched on. Test with a real signed-in user; if requests fail with a plain gateway 401, switch it off (the functions check the user's login themselves).
- **`docs/ARCHITECTURE.md`:** add Supabase as the backend (section 5.1 still says no backend is required).
- **Hardware test:** run the firmware on the real UNO + NEO-6M + OLED and confirm the OLED controller and I2C address.
- **Unused table:** `device_tokens` is no longer used by anything and can be dropped once nothing depends on it.
