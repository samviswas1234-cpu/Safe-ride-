-- SafeRide architecture v1: pairing, latest device state, opt-in history.
-- Idempotent and non-destructive: safe to run on a database that already has
-- 202611300001 applied and a hand-made device_claim_codes table.

-- One-time pairing codes (only a SHA-256 hash is stored).
create table if not exists public.device_claim_codes (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.devices(id) on delete cascade,
  code_hash text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.device_claim_codes add column if not exists created_at timestamptz not null default now();
create unique index if not exists device_claim_codes_code_hash_key
  on public.device_claim_codes(code_hash);
alter table public.device_claim_codes enable row level security;
revoke all on public.device_claim_codes from anon, authenticated;

-- Failed pairing attempts, used for rate limiting by the claim-device function.
create table if not exists public.pairing_attempts (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete cascade,
  attempted_at timestamptz not null default now()
);
create index if not exists pairing_attempts_user_time_idx
  on public.pairing_attempts(user_id, attempted_at desc);
alter table public.pairing_attempts enable row level security;
revoke all on public.pairing_attempts from anon, authenticated;

-- Device columns.
alter table public.devices add column if not exists firmware_version text;
alter table public.devices add column if not exists claimed_at timestamptz;
alter table public.devices add column if not exists store_history boolean not null default false;
alter table public.devices add column if not exists history_retention_days integer not null default 7;
do $$ begin
  alter table public.devices add constraint devices_history_retention_days_check
    check (history_retention_days between 1 and 90);
exception when duplicate_object then null; end $$;

-- Latest state only: one row per device, overwritten on every telemetry line.
create table if not exists public.device_status (
  device_id uuid primary key references public.devices(id) on delete cascade,
  fix boolean not null,
  latitude double precision check (latitude is null or latitude between -90 and 90),
  longitude double precision check (longitude is null or longitude between -180 and 180),
  speed_kmph double precision check (speed_kmph is null or speed_kmph >= 0),
  satellites integer check (satellites is null or satellites >= 0),
  hdop double precision check (hdop is null or hdop >= 0),
  fix_age_ms integer check (fix_age_ms is null or fix_age_ms >= 0),
  firmware_version text,
  received_at timestamptz not null default now(),
  constraint device_status_fix_has_coords check (not fix or (latitude is not null and longitude is not null))
);
alter table public.device_status enable row level security;
revoke all on public.device_status from anon;
grant select on public.device_status to authenticated;
drop policy if exists "Owners read their device status" on public.device_status;
create policy "Owners read their device status" on public.device_status
  for select to authenticated using (
    exists (select 1 from public.devices d
      where d.id = device_status.device_id and d.owner_user_id = auth.uid())
  );

-- History table (written only when devices.store_history is true).
alter table public.gps_readings add column if not exists speed_kmph double precision check (speed_kmph is null or speed_kmph >= 0);
alter table public.gps_readings add column if not exists satellites integer check (satellites is null or satellites >= 0);
alter table public.gps_readings add column if not exists hdop double precision check (hdop is null or hdop >= 0);
alter table public.gps_readings add column if not exists fix_age_ms integer check (fix_age_ms is null or fix_age_ms >= 0);

-- Provisioning a pairing code (run manually in the SQL editor, never commit codes):
--   1. Generate a code:   select encode(extensions.gen_random_bytes(16), 'hex');
--   2. Store its hash (replace <code>) and give the code to the owner:
-- insert into public.device_claim_codes(device_id, code_hash, expires_at)
-- select id, encode(extensions.digest(lower('<code>'), 'sha256'), 'hex'), now() + interval '7 days'
-- from public.devices where device_code = 'SR-DEMO-001' and owner_user_id is null;
