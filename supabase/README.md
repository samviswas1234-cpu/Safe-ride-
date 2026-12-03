# SafeRide backend setup (Supabase)

This adds backend source files only. It does not change the existing website design and does not deploy anything automatically.

## 1. Create the database schema
In Supabase Dashboard → SQL Editor, open and run:
- `supabase/migrations/202611300001_saferide_backend.sql` 

The schema creates devices, hashed device credentials, GPS readings, and test-event storage. Row Level Security prevents public reads and direct client writes.

## 2. Create a demo device
In SQL Editor, create a device:
```sql
insert into public.devices (device_code, display_name)
values ('SR-DEMO-001', 'SafeRide classroom prototype')
on conflict (device_code) do nothing;
```

Generate a long random device token privately (at least 32 random characters). Never publish it in GitHub or the website. Hash it in SQL:
```sql
insert into public.device_tokens (device_id, token_hash)
select id,
       encode(extensions.digest('PASTE_YOUR_PRIVATE_RANDOM_TOKEN_HERE', 'sha256'), 'hex')
from public.devices
where device_code = 'SR-DEMO-001'
on conflict (device_id) do update set token_hash = excluded.token_hash;
```
Keep the original token private; the hardware sender will need it.

## 3. Deploy the GPS ingestion Edge Function
Install Supabase CLI, sign in, link this project, then set the server secret and deploy:
```sh
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase secrets set SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVICE_ROLE_KEY
supabase functions deploy ingest-gps
```
The Supabase project URL is supplied to the function automatically in hosted Edge Functions. Never put the service-role key in browser code, Arduino code, or GitHub.

## 3b. Device pairing (claim-device)
Run `supabase/migrations/202612030001_device_pairing.sql`, then deploy the function:
```sh
supabase functions deploy claim-device
```
Provision a one-time code for an unowned device (use the commented SQL at the bottom of the migration with a long random code, e.g. 12+ characters). Only the hash is stored; give the plaintext code to the owner once. They enter it on the dashboard after signing in. Codes are single-use, expire after the chosen window, and are rate-limited to 5 failed attempts per 15 minutes per user.

## 4. Request format
POST to `https://YOUR_PROJECT_REF.supabase.co/functions/v1/ingest-gps`
Header: `Content-Type: application/json`
Header: `x-device-token: YOUR_PRIVATE_DEVICE_TOKEN`
Body:
```json
{
  "device_code": "SR-DEMO-001",
  "latitude": 0.0,
  "longitude": 0.0,
  "accuracy_m": 10,
  "recorded_at": "2026-11-30T12:00:00Z"
}
```
Use only test coordinates until the prototype is fully tested. The endpoint accepts HTTPS requests, validates the per-device token, stores readings, and updates last_seen_at.

## 5. Online/offline status
The device is online when its last_seen_at is within the chosen heartbeat window (for example, 2 minutes); otherwise show offline. Do not treat a GPS fix as proof that emergency alerts or crash detection work.

## 6. Remaining integration
The current GitHub Pages site still needs its dashboard wired to authenticated, owner-scoped reads. Do not expose GPS coordinates to anonymous visitors. The Arduino/laptop/phone data bridge and ESP32-CAM transport must also be implemented and tested before claiming live hardware connectivity.
