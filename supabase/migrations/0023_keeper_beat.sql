-- F111 — when the keeper last ran, so the Health page can say it stopped while
-- no job waits. One row for the whole app and no company's data, so it sits in
-- the private schema of 0004; the server role alone may execute the two
-- functions that reach it. Safe to apply twice.

create table if not exists app_private.keeper_beat (
  only_row boolean primary key default true check (only_row),
  beat_at timestamptz not null
);
alter table app_private.keeper_beat enable row level security;
revoke all on table app_private.keeper_beat from public;

create or replace function public.app_record_keeper_beat(p_beat_at timestamptz)
returns void
language sql
security definer
set search_path = app_private, pg_temp
as $$
  insert into app_private.keeper_beat (beat_at) values (p_beat_at)
  on conflict (only_row) do update set beat_at = greatest(keeper_beat.beat_at, excluded.beat_at);
$$;

create or replace function public.app_last_keeper_beat()
returns timestamptz
language sql
stable
security definer
set search_path = app_private, pg_temp
as $$
  select beat_at from app_private.keeper_beat;
$$;

-- Supabase grants every new function in public to anon and authenticated.
do $$
declare
  v_role text;
begin
  revoke execute on function public.app_record_keeper_beat(timestamptz), public.app_last_keeper_beat() from public;
  foreach v_role in array array['anon', 'authenticated'] loop
    if to_regrole(v_role) is not null then
      execute format('revoke execute on function public.app_record_keeper_beat(timestamptz), public.app_last_keeper_beat() from %I', v_role);
    end if;
  end loop;
end
$$;
grant execute on function public.app_record_keeper_beat(timestamptz), public.app_last_keeper_beat() to service_role;
