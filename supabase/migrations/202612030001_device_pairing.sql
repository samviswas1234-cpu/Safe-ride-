-- One-time device pairing codes. Only a SHA-256 hash is stored.
alter table public.devices
  add column if not exists pairing_code_hash text,
  add column if not exists pairing_expires_at timestamptz,
  add column if not exists claimed_at timestamptz;

create unique index if not exists devices_pairing_code_hash_idx
  on public.devices(pairing_code_hash) where pairing_code_hash is not null;

-- Failed-attempt log used by the claim-device function for rate limiting.
create table if not exists public.pairing_attempts (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  attempted_at timestamptz not null default now()
);
create index if not exists pairing_attempts_user_idx
  on public.pairing_attempts(user_id, attempted_at desc);
alter table public.pairing_attempts enable row level security;
-- No policies: only the service-role Edge Function can access this table.

-- Provision a code for an unowned device (run privately, give the plaintext to the owner once):
-- update public.devices
-- set pairing_code_hash = encode(extensions.digest(lower('REPLACE-WITH-RANDOM-CODE'), 'sha256'), 'hex'),
--     pairing_expires_at = now() + interval '7 days'
-- where device_code = 'SR-DEMO-001' and owner_user_id is null;
