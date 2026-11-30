-- SafeRide backend schema (Supabase PostgreSQL)
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  device_code text not null unique,
  display_name text not null default 'SafeRide device',
  owner_user_id uuid references auth.users(id) on delete cascade,
  is_active boolean not null default true,
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.device_tokens (
  device_id uuid primary key references public.devices(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.gps_readings (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices(id) on delete cascade,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  accuracy_m double precision check (accuracy_m is null or accuracy_m >= 0),
  recorded_at timestamptz not null default now(),
  received_at timestamptz not null default now()
);
create index if not exists gps_readings_device_received_idx
  on public.gps_readings(device_id, received_at desc);

create table if not exists public.emergency_events (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.devices(id) on delete cascade,
  event_type text not null check (event_type in ('manual_test','sos','impact_test')),
  event_status text not null default 'test' check (event_status in ('test','confirmed','cancelled')),
  created_at timestamptz not null default now()
);

alter table public.devices enable row level security;
alter table public.device_tokens enable row level security;
alter table public.gps_readings enable row level security;
alter table public.emergency_events enable row level security;

-- Only an authenticated device owner can read their device and its records.
drop policy if exists "Owners read their devices" on public.devices;
create policy "Owners read their devices" on public.devices
  for select to authenticated using (owner_user_id = auth.uid());

drop policy if exists "Owners read their GPS readings" on public.gps_readings;
create policy "Owners read their GPS readings" on public.gps_readings
  for select to authenticated using (
    exists (select 1 from public.devices d
      where d.id = gps_readings.device_id and d.owner_user_id = auth.uid())
  );

drop policy if exists "Owners read their emergency events" on public.emergency_events;
create policy "Owners read their emergency events" on public.emergency_events
  for select to authenticated using (
    exists (select 1 from public.devices d
      where d.id = emergency_events.device_id and d.owner_user_id = auth.uid())
  );

-- No client-side access to device tokens or direct writes to telemetry tables.
-- The Edge Function uses the server-side service-role key and validates device tokens.

-- After creating a device, provision a long random token (keep it secret).
-- Store only its SHA-256 hash in device_tokens, for example:
-- insert into public.device_tokens(device_id, token_hash)
-- select id, encode(extensions.digest('REPLACE_WITH_LONG_RANDOM_DEVICE_TOKEN', 'sha256'), 'hex')
-- from public.devices where device_code = 'SR-DEMO-001';
