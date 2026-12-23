-- F104 — Convert & Flow link, Vault and the hand-over log (C12).
--
-- The three Convert & Flow values (location id, private integration token and
-- stored sign-in token) live ONLY in Supabase Vault, under deterministic names
-- `caf:<company uuid>:<secret name>`. The public tables here hold state, names
-- and times only: no table, log, event or job row has a column for a value.
--
-- One database function, public.caf_hand_over_secret, hands one value to a
-- job. It refuses a caller with no live job lease for that company and writes
-- a line to public.secret_reads for every read it makes (who, which job, when;
-- never the value). public.caf_unlink destroys every stored value for one
-- company and moves that company's browser jobs to wait with a plain line.
-- Every statement is safe to apply twice: the second run creates and changes
-- nothing.
--
-- The server key (service_role) is the only caller of the write and hand-over
-- functions. It stays out of the page, the engine and every sandbox.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end
$$;
grant usage on schema public to service_role;

-- ---------------------------------------------------------------------------
-- Connections: states and times only (Design 10)
-- ---------------------------------------------------------------------------

create table if not exists public.caf_connections (
  company_id uuid primary key references public.companies(company_id) on delete restrict,
  state text not null default 'not_linked' check (state in ('linked', 'not_linked', 'needs_attention')),
  note text check (note is null or char_length(note) between 1 and 300),
  last_worked_at timestamptz,
  linked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.caf_connections enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'caf_connections' and policyname = 'caf_connections_company_isolation'
  ) then
    execute $policy$create policy caf_connections_company_isolation on public.caf_connections for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'caf_connections' and policyname = 'caf_connections_worker_read'
  ) then
    execute $policy$create policy caf_connections_worker_read on public.caf_connections for select to worker using (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;
-- app_apply_walls() (0002_walls.sql) runs over every table with company_id on
-- each migration pass, so a second pass adds write rules and worker writes to
-- this table. F104 keeps caf_connections read-only outside service_role: drop
-- those rules and grants on every pass so the second apply matches the first.
drop policy if exists caf_connections_write_roles_insert on public.caf_connections;
drop policy if exists caf_connections_write_roles_update on public.caf_connections;
drop policy if exists caf_connections_write_roles_delete on public.caf_connections;
drop policy if exists caf_connections_worker_isolation on public.caf_connections;
revoke insert, update, delete, truncate on public.caf_connections from authenticated, worker;
grant select on public.caf_connections to authenticated;
grant select on public.caf_connections to worker;
grant select, insert, update, delete on public.caf_connections to service_role;

-- ---------------------------------------------------------------------------
-- Oversight: every secret read is logged, append only (who, which job, when)
-- ---------------------------------------------------------------------------

create table if not exists public.secret_reads (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  secret_name text not null check (secret_name in ('caf_location_id', 'caf_private_token', 'caf_signin_token')),
  job_id uuid not null,
  read_by text not null check (
    char_length(read_by) between 1 and 128
    and position(E'\n' in read_by) = 0
    and position(E'\r' in read_by) = 0
  ),
  read_at timestamptz not null default now()
);
create index if not exists secret_reads_company_read_at_idx on public.secret_reads (company_id, read_at desc);
alter table public.secret_reads enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'secret_reads' and policyname = 'secret_reads_company_read'
  ) then
    execute $policy$create policy secret_reads_company_read on public.secret_reads for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'secret_reads' and policyname = 'secret_reads_worker_read'
  ) then
    execute $policy$create policy secret_reads_worker_read on public.secret_reads for select to worker using (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;
grant select on public.secret_reads to authenticated;
grant select on public.secret_reads to worker;
grant select, insert on public.secret_reads to service_role;

-- ---------------------------------------------------------------------------
-- Small internal checks and Vault helpers
-- ---------------------------------------------------------------------------

create or replace function public.caf_secret_name(p_company_id uuid, p_secret_name text)
returns text
language sql
immutable
as $$
  select 'caf:' || p_company_id::text || ':' || p_secret_name;
$$;

create or replace function public.caf_check_secret_name(p_secret_name text)
returns text
language plpgsql
immutable
as $$
begin
  if p_secret_name is null or p_secret_name not in ('caf_location_id', 'caf_private_token', 'caf_signin_token') then
    raise exception 'caf_unknown_secret_name' using errcode = '22023';
  end if;
  return p_secret_name;
end
$$;

create or replace function public.caf_check_one_line(p_value text, p_field text, p_max integer)
returns text
language plpgsql
immutable
as $$
begin
  if p_value is null
     or char_length(p_value) < 1
     or char_length(p_value) > p_max
     or position(E'\n' in p_value) > 0
     or position(E'\r' in p_value) > 0 then
    raise exception 'caf_% must be one plain line of 1 to % characters', p_field, p_max using errcode = '22023';
  end if;
  return p_value;
end
$$;

-- One secret per company per name: create it in Vault, or replace the value
-- under the same name. The name carries only the company and the fixed secret
-- name, never a value.
create or replace function public.caf_put_secret(p_name text, p_value text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  select s.id into v_id from vault.secrets s where s.name = p_name;
  if v_id is null then
    perform vault.create_secret(p_value, p_name, 'Convert & Flow link');
  else
    perform vault.update_secret(v_id, p_value, p_name, 'Convert & Flow link');
  end if;
end
$$;

-- Every heavy job is a sandbox job that needs the browser (Design 3, Design
-- 4); without a live link they wait with the given plain line.
create or replace function public.caf_wait_browser_jobs(p_company_id uuid, p_line text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.jobs j
     set state = 'waiting',
         waiting_on = 'sign-in',
         reason = p_line,
         lease_expires_at = null,
         updated_at = now()
   where j.company_id = p_company_id
     and j.kind = 'heavy'
     and j.state in ('queued', 'running');
end
$$;

-- ---------------------------------------------------------------------------
-- The link's write functions (server key only)
-- ---------------------------------------------------------------------------

-- Bring the three named values from the paired box once, after the owner's
-- yes; put them in Vault and keep states and times only.
create or replace function public.caf_store_link(
  p_company_id uuid,
  p_location_id text,
  p_private_token text,
  p_signin_token text
)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_location text := public.caf_check_one_line(p_location_id, 'location_id', 512);
  v_private text := public.caf_check_one_line(p_private_token, 'private_token', 8192);
  v_signin text := public.caf_check_one_line(p_signin_token, 'signin_token', 8192);
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_location_id'), v_location);
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_private_token'), v_private);
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_signin_token'), v_signin);
  insert into public.caf_connections (company_id, state, note, linked_at, updated_at)
  values (p_company_id, 'linked', null, now(), now())
  on conflict (company_id) do update
    set state = 'linked',
        note = null,
        linked_at = coalesce(public.caf_connections.linked_at, now()),
        updated_at = now()
  returning * into v_row;
  return v_row;
end
$$;

-- The sign-in window keeps the resulting sign-in token in Vault and marks the
-- link live.
create or replace function public.caf_store_signin_token(
  p_company_id uuid,
  p_signin_token text
)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_token text := public.caf_check_one_line(p_signin_token, 'signin_token', 8192);
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_signin_token'), v_token);
  insert into public.caf_connections (company_id, state, note, linked_at, updated_at)
  values (p_company_id, 'linked', null, now(), now())
  on conflict (company_id) do update
    set state = 'linked',
        note = null,
        linked_at = coalesce(public.caf_connections.linked_at, now()),
        updated_at = now()
  returning * into v_row;
  return v_row;
end
$$;

-- Every successful job stamps "last worked"; a fresh sign-in token from the
-- mint replaces the stored one only when it differs.
create or replace function public.caf_record_worked(
  p_company_id uuid,
  p_signin_token text default null
)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_new text;
  v_name text;
  v_existing text;
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  if p_signin_token is not null then
    v_new := public.caf_check_one_line(p_signin_token, 'signin_token', 8192);
    v_name := public.caf_secret_name(p_company_id, 'caf_signin_token');
    select ds.decrypted_secret into v_existing from vault.decrypted_secrets ds where ds.name = v_name;
    if v_existing is distinct from v_new then
      perform public.caf_put_secret(v_name, v_new);
    end if;
  end if;
  insert into public.caf_connections (company_id, state, note, last_worked_at, linked_at, updated_at)
  values (p_company_id, 'linked', null, now(), now(), now())
  on conflict (company_id) do update
    set state = 'linked',
        note = null,
        last_worked_at = now(),
        linked_at = coalesce(public.caf_connections.linked_at, now()),
        updated_at = now()
  returning * into v_row;
  return v_row;
end
$$;

-- A dead token (Skill 6 exit code 3) flips the link to "needs you to sign in
-- again" and every browser job that needs it waits with that plain line.
create or replace function public.caf_mark_needs_sign_in(
  p_company_id uuid,
  p_note text default 'needs you to sign in again'
)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_note text := public.caf_check_one_line(coalesce(p_note, 'needs you to sign in again'), 'note', 300);
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  insert into public.caf_connections (company_id, state, note, updated_at)
  values (p_company_id, 'needs_attention', v_note, now())
  on conflict (company_id) do update
    set state = 'needs_attention',
        note = v_note,
        updated_at = now()
  returning * into v_row;
  perform public.caf_wait_browser_jobs(p_company_id, v_note);
  return v_row;
end
$$;

-- Unlink destroys every stored value for that company at once and moves that
-- company's browser jobs to wait with a plain line.
create or replace function public.caf_unlink(p_company_id uuid)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  delete from vault.secrets s
   where s.name in (
     public.caf_secret_name(p_company_id, 'caf_location_id'),
     public.caf_secret_name(p_company_id, 'caf_private_token'),
     public.caf_secret_name(p_company_id, 'caf_signin_token')
   );
  insert into public.caf_connections (company_id, state, note, linked_at, updated_at)
  values (p_company_id, 'not_linked', null, null, now())
  on conflict (company_id) do update
    set state = 'not_linked',
        note = null,
        linked_at = null,
        updated_at = now()
  returning * into v_row;
  perform public.caf_wait_browser_jobs(p_company_id, 'Convert & Flow is not linked yet. Link it in Connections.');
  return v_row;
end
$$;

-- ---------------------------------------------------------------------------
-- The one database function that hands a value to a job, with its log
-- ---------------------------------------------------------------------------

create or replace function public.caf_hand_over_secret(
  p_company_id uuid,
  p_secret_name text,
  p_job_id uuid,
  p_read_by text default 'job_runner'
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := public.caf_secret_name(p_company_id, public.caf_check_secret_name(p_secret_name));
  v_read_by text := public.caf_check_one_line(coalesce(p_read_by, 'job_runner'), 'read_by', 128);
  v_has_lease boolean;
  v_secret text;
begin
  if p_company_id is null or p_job_id is null then
    raise exception 'caf_company_and_job_required' using errcode = '22023';
  end if;

  select exists (
    select 1
      from public.jobs j
     where j.id = p_job_id
       and j.company_id = p_company_id
       and j.state = 'running'
       and j.attempts >= 1
       and j.lease_expires_at is not null
       and j.lease_expires_at > now()
  ) into v_has_lease;
  if not v_has_lease then
    raise exception 'no live job lease for that company' using errcode = 'P0001';
  end if;

  select ds.decrypted_secret into v_secret
    from vault.decrypted_secrets ds
   where ds.name = v_name;
  if v_secret is null then
    raise exception 'caf secret not found' using errcode = 'P0002';
  end if;

  insert into public.secret_reads (company_id, secret_name, job_id, read_by, read_at)
  values (p_company_id, p_secret_name, p_job_id, v_read_by, now());
  return v_secret;
end
$$;

-- ---------------------------------------------------------------------------
-- Privileges: only the server key calls the write and hand-over functions
-- ---------------------------------------------------------------------------

revoke all on function public.caf_secret_name(uuid, text) from public;
revoke all on function public.caf_check_secret_name(text) from public;
revoke all on function public.caf_check_one_line(text, text, integer) from public;
revoke all on function public.caf_put_secret(text, text) from public;
revoke all on function public.caf_wait_browser_jobs(uuid, text) from public;
revoke all on function public.caf_store_link(uuid, text, text, text) from public;
revoke all on function public.caf_store_signin_token(uuid, text) from public;
revoke all on function public.caf_record_worked(uuid, text) from public;
revoke all on function public.caf_mark_needs_sign_in(uuid, text) from public;
revoke all on function public.caf_unlink(uuid) from public;
revoke all on function public.caf_hand_over_secret(uuid, text, uuid, text) from public;

grant execute on function public.caf_store_link(uuid, text, text, text) to service_role;
grant execute on function public.caf_store_signin_token(uuid, text) to service_role;
grant execute on function public.caf_record_worked(uuid, text) to service_role;
grant execute on function public.caf_mark_needs_sign_in(uuid, text) to service_role;
grant execute on function public.caf_unlink(uuid) to service_role;
grant execute on function public.caf_hand_over_secret(uuid, text, uuid, text) to service_role;
