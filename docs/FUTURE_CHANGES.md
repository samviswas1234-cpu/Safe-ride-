# SafeRide: Future Changes

Planned changes that are **not** part of the current build. Each entry says what changes, why, and what it touches. Add new items at the end of "Planned".

---

## Planned

### 1. _More to come_

---

## Follow-ups

- **Hardware test:** run the firmware on the real UNO + NEO-6M + OLED and confirm the OLED controller and I2C address.
- **Clerk production instance** once a domain exists. The development instance allows 100 users and shows a "Development mode" badge. Moving to production is a key swap.
- **Measure Convex free-plan usage** after a week of forwarding, and adjust the forwarding interval if needed.
- **Delete the paused Supabase project** after 30 days, and the `pg_dump` with it.

---

## Done

### Move the backend from Supabase to Convex

The backend is now Convex (database, functions, crons) with Clerk for sign-in. Convex queries are live, so the dashboard's My device panel updates the moment telemetry arrives. The privacy rules did not change: latest state only by default, opt-in history with retention, no public GPS data, and single-use pairing codes stored only as hashes. Clerk was chosen over Convex Auth because Convex Auth v2 cannot verify the bcrypt password hashes Supabase uses, so copied users could not sign in with their old passwords. Clerk's importer keeps them. The existing data was copied across with the scripts in `scripts/migrate/`, and the Supabase project is paused, not deleted. The Supabase code was removed from the repo. The landing page no longer has backend code, and one GitHub Pages workflow publishes the landing page, the GPS console and the dashboard at `/app/`.
