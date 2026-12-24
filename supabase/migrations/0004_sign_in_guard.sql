-- F96 — the sign-in guard (wrong codes, lockout and codes sent) lives in one
-- private table, not in auth.users app_metadata. The table sits in a schema
-- that is not exposed to the browser; the server role alone may execute the
-- security-definer functions that reach it. Safe to apply twice.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end
$$;

create schema if not exists app_private;
revoke all on schema app_private from public;

create table if not exists app_private.sign_in_guard (
  email_hash text primary key check (char_length(email_hash) between 16 and 128),
  wrong_codes integer not null default 0 check (wrong_codes >= 0),
  locked_until timestamptz,
  codes_sent timestamptz[] not null default '{}'::timestamptz[],
  updated_at timestamptz not null default now()
);
alter table app_private.sign_in_guard enable row level security;
revoke all on table app_private.sign_in_guard from public;

create or replace function public.app_read_sign_in_guard(p_email_hash text)
returns table (wrong_codes integer, locked_until timestamptz, codes_sent timestamptz[])
language sql
stable
security definer
set search_path = app_private, pg_temp
as $$
  select g.wrong_codes, g.locked_until, g.codes_sent
  from app_private.sign_in_guard g
  where g.email_hash = p_email_hash;
$$;

create or replace function public.app_write_sign_in_guard(
  p_email_hash text,
  p_wrong_codes integer,
  p_locked_until timestamptz,
  p_codes_sent timestamptz[]
)
returns void
language sql
security definer
set search_path = app_private, pg_temp
as $$
  insert into app_private.sign_in_guard (email_hash, wrong_codes, locked_until, codes_sent, updated_at)
  values (p_email_hash, p_wrong_codes, p_locked_until, coalesce(p_codes_sent, '{}'::timestamptz[]), now())
  on conflict (email_hash) do update set
    wrong_codes = excluded.wrong_codes,
    locked_until = excluded.locked_until,
    codes_sent = excluded.codes_sent,
    updated_at = now();
$$;

-- One atomic statement adds one wrong code and locks at three for an hour.
create or replace function public.app_record_wrong_sign_in_code(
  p_email_hash text,
  p_now timestamptz
)
returns table (wrong_codes integer, locked_until timestamptz)
language sql
security definer
set search_path = app_private, pg_temp
as $$
  insert into app_private.sign_in_guard (email_hash, wrong_codes, locked_until, codes_sent, updated_at)
  values (p_email_hash, 1, null, '{}'::timestamptz[], p_now)
  on conflict (email_hash) do update set
    wrong_codes = sign_in_guard.wrong_codes + 1,
    locked_until = case
      when sign_in_guard.wrong_codes + 1 >= 3 then p_now + interval '1 hour'
      else sign_in_guard.locked_until
    end,
    updated_at = p_now
  returning sign_in_guard.wrong_codes, sign_in_guard.locked_until;
$$;

revoke all on function public.app_read_sign_in_guard(text) from public;
revoke all on function public.app_write_sign_in_guard(text, integer, timestamptz, timestamptz[]) from public;
revoke all on function public.app_record_wrong_sign_in_code(text, timestamptz) from public;
grant usage on schema app_private to service_role;
grant execute on function public.app_read_sign_in_guard(text) to service_role;
grant execute on function public.app_write_sign_in_guard(text, integer, timestamptz, timestamptz[]) to service_role;
grant execute on function public.app_record_wrong_sign_in_code(text, timestamptz) to service_role;
