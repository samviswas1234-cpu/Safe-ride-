# SafeRide backend (Supabase)

Architecture: the signed-in laptop browser reads the Arduino over Web Serial and forwards each GPS line to the `ingest-telemetry` function. No device token, no Python bridge. Deploying is a manual step; nothing here deploys automatically.

## 1. Database
In the SQL Editor, run in order:
1. `supabase/migrations/202611300001_saferide_backend.sql`
2. `supabase/migrations/202612030002_architecture_v1.sql` (idempotent, non-destructive)

Create a device if needed:
```sql
insert into public.devices (device_code, display_name)
values ('SR-DEMO-001', 'SafeRide classroom prototype') on conflict (device_code) do nothing;
```

## 2. Pairing code
Generate a code, then store only its hash (the snippet is also at the bottom of the migration):
```sql
select encode(extensions.gen_random_bytes(16), 'hex');   -- the 32-hex-char code
insert into public.device_claim_codes(device_id, code_hash, expires_at)
select id, encode(extensions.digest(lower('<code>'), 'sha256'), 'hex'), now() + interval '7 days'
from public.devices where device_code = 'SR-DEMO-001' and owner_user_id is null;
```
Never commit codes. Codes are single-use.

## 3. Deploy (manual)
```
supabase functions deploy claim-device
supabase functions deploy ingest-telemetry
supabase functions delete ingest-gps     # old device-token upload path, now replaced
```
`device_tokens` is no longer used; the table is left in place.

## 4. Function contracts
Both need `Authorization: Bearer <user JWT>` (supabase-js `functions.invoke` adds it). Every outcome is HTTP 200 with `{success:false, error:"..."}` or `{success:true, ...}`, so `invoke` never hides the message behind a non-2xx error.

**claim-device** — `{ "code": "<32 hex chars, case/spaces ignored>" }`
-> `{ success:true, device_id, display_name }`. Max 5 failed attempts per user per 15 minutes. Inactive or already-owned devices are refused and the code stays usable.

**ingest-telemetry** — `{ "device_id": "<uuid>", "telemetry": { ...one Arduino "gps" line } }`
```json
{"device_id":"<uuid>","telemetry":{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":true,"lat":8.7642,"lon":78.1348,"speed_kmph":0.8,"satellites":7,"hdop":1.2,"age_ms":450}}
```
-> `{ success:true, received_at, fix, stored_history }`. The caller must own an active device. Only `type:"gps"` is accepted; a "fix" older than 2000 ms is stored as `fix:false` with no coordinates. The latest state is upserted into `device_status`; `devices.last_seen_at` and `firmware_version` are updated.

## 5. History (opt-in)
Off by default. Enable per device:
```sql
update public.devices set store_history = true, history_retention_days = 7 where device_code = 'SR-DEMO-001';
```
Valid fixes are then appended to `gps_readings`, and rows older than `history_retention_days` (1-90) are deleted on each write.

## 6. Privacy
- Default: only the latest state (`device_status`, one row per device) is kept; no location history.
- `anon` has no access to any table; owners can only `select` their own `device_status`, `gps_readings` and devices. All writes go through the functions using the service-role key.
- `device_claim_codes` and `pairing_attempts` are not readable by clients; codes are stored as SHA-256 hashes.

## Tests
See `supabase/tests/README.md`.
