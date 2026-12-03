-- SafeRide crash events: lets emergency_events record crashes reported by the
-- report-event function. Idempotent and additive: safe to run more than once
-- and on a database that already has 202611300001 and 202612030002 applied.
-- Existing rows and the owner-read RLS policy are untouched.

-- Widen the check constraints. Their names are looked up in pg_constraint
-- rather than assumed, because the original table was created with inline
-- (auto-named) checks.
do $$
declare
  c record;
begin
  for c in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.emergency_events'::regclass
      and con.contype = 'c'
      and (pg_get_constraintdef(con.oid) ilike '%event_type%'
        or pg_get_constraintdef(con.oid) ilike '%event_status%')
  loop
    execute format('alter table public.emergency_events drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.emergency_events
  add constraint emergency_events_event_type_check
  check (event_type in ('manual_test','sos','impact_test','crash'));

alter table public.emergency_events
  add constraint emergency_events_event_status_check
  check (event_status in ('test','confirmed','cancelled','detected'));

-- Crash details. All nullable: older rows have none of them.
alter table public.emergency_events add column if not exists source text;
alter table public.emergency_events add column if not exists device_event_id integer;
alter table public.emergency_events add column if not exists latitude double precision;
alter table public.emergency_events add column if not exists longitude double precision;
alter table public.emergency_events add column if not exists speed_before double precision;
alter table public.emergency_events add column if not exists speed_after double precision;
alter table public.emergency_events add column if not exists peak_g double precision;
alter table public.emergency_events add column if not exists cancelled_at timestamptz;

do $$ begin
  alter table public.emergency_events add constraint emergency_events_source_check
    check (source in ('gps_decel','impact','simulated'));
exception when duplicate_object then null; end $$;

-- report-event looks up the newest uncancelled row of a device by its device event id.
create index if not exists emergency_events_device_event_idx
  on public.emergency_events(device_id, device_event_id, created_at desc);
