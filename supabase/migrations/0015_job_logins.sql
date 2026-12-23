-- COMPANYLOGIN — a page job's own database login (Design 2, C02).
--
-- The shared worker login can name any company, so it never enters a sandbox.
-- The keeper opens one login for one running heavy job. The database itself
-- ties that login to the job's company: the row rules ask who logged in
-- (session_user, which no SET, SET ROLE or function can change) and look the
-- company up in a table the login cannot read or write. The login sees nothing
-- from the moment its time is over or its job no longer runs, whatever the
-- keeper does; the keeper also takes the login itself away.
--
-- Every statement is safe to apply twice.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'job_worker') then
    create role job_worker nologin nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;
end
$$;
grant usage on schema public, ufa to job_worker;

-- Its own schema: Supabase's API does not show it, and app_apply_walls() would
-- hand a table in public to the worker.
create schema if not exists job_private;
create table if not exists job_private.logins (
  role_name name primary key,
  company_id uuid not null,
  job_id uuid not null,
  attempt integer not null,
  ends_at timestamptz not null,
  foreign key (job_id, company_id) references public.jobs(id, company_id) on delete cascade
);
alter table job_private.logins enable row level security;

create or replace view job_private.live_logins
with (security_invoker = true) as
select l.role_name, l.company_id
from job_private.logins l
join public.jobs j on j.id = l.job_id and j.company_id = l.company_id
where l.ends_at > clock_timestamp()
  and j.state = 'running'
  and j.attempts = l.attempt
  and not j.stop_requested;

-- The one company of the login that is asking, or null.
create or replace function public.job_company_id()
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select company_id from job_private.live_logins where role_name = session_user;
$$;

-- Like the worker, a job reads its company's approvals and may ask for one,
-- and never writes a decision.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_job_read'
  ) then
    create policy approvals_job_read on public.approvals for select to job_worker
      using (company_id = (select public.job_company_id()));
    create policy approvals_job_ask on public.approvals for insert to job_worker
      with check (company_id = (select public.job_company_id()) and status = 'pending' and decided_by is null and decided_at is null and decided_in is null);
  end if;
end
$$;
grant select, insert on public.approvals to job_worker;
grant select on public.approval_queue to job_worker;

-- One login for one running heavy job. The company comes from the job's row,
-- never from the caller. The caller sends a SCRAM verifier, not the password,
-- so the password is in no statement, log or table of the database.
create or replace function public.app_open_job_login(
  p_job_id uuid,
  p_attempt integer,
  p_seconds integer,
  p_verifier text
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_role text := 'ufa_job_' || replace(gen_random_uuid()::text, '-', '');
  v_ends_at timestamptz := clock_timestamp() + make_interval(secs => p_seconds);
  v_table record;
begin
  if p_seconds is null or p_seconds not between 1 and 1800 then
    raise exception 'a job login lasts 1 to 1800 seconds';
  end if;
  if p_verifier is null or p_verifier !~ '^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$' then
    raise exception 'a job login needs a SCRAM-SHA-256 verifier';
  end if;
  lock table job_private.logins in share row exclusive mode;

  insert into job_private.logins (role_name, company_id, job_id, attempt, ends_at)
  select v_role, j.company_id, j.id, j.attempts, v_ends_at
  from public.jobs j
  where j.id = p_job_id and j.attempts = p_attempt and j.kind = 'heavy' and j.state = 'running' and not j.stop_requested;
  if not found then
    raise exception 'that job is not running';
  end if;

  -- The engine makes its tables after the migrations, so a table gets its job
  -- rule here, the first time a job needs it.
  for v_table in
    select c.relname, exists (
      select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'client_id' and not a.attisdropped
    ) as walled
    from pg_class c
    where c.relnamespace = 'ufa'::regnamespace and c.relkind = 'r'
  loop
    if v_table.walled then
      if not exists (
        select 1 from pg_policies
        where schemaname = 'ufa' and tablename = v_table.relname and policyname = 'engine_job_company'
      ) then
        execute format(
          'create policy engine_job_company on ufa.%I for all to job_worker using (client_id = (select public.job_company_id())::text) with check (client_id = (select public.job_company_id())::text)',
          v_table.relname
        );
        execute format('grant select, insert, update, delete on ufa.%I to job_worker', v_table.relname);
      end if;
    elsif v_table.relname = 'store_meta' then
      grant select on ufa.store_meta to job_worker; -- the engine's version stamp: no company's data
    end if;
  end loop;

  execute format(
    'create role %I login nosuperuser nocreatedb nocreaterole nobypassrls password %L valid until %L in role job_worker',
    v_role, p_verifier, v_ends_at
  );
  -- The pooler may give every transaction another connection, so a SET search_path of the engine does not hold.
  execute format('alter role %I set search_path = ufa, public', v_role);
  return v_role;
end
$$;

-- Takes one login away, and with it every leftover: a login whose time is over
-- or whose job no longer runs. Answers how many are gone.
create or replace function public.app_close_job_logins(p_role text default null)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_role text;
  v_gone integer := 0;
begin
  lock table job_private.logins in share row exclusive mode;
  for v_role in
    select r.rolname
    from pg_roles r
    where r.rolname ~ '^ufa_job_[0-9a-f]{32}$'
      and (r.rolname = p_role or not exists (select 1 from job_private.live_logins l where l.role_name = r.rolname))
  loop
    delete from job_private.logins where role_name = v_role; -- from here on it sees nothing, even if the rest fails
    begin
      execute format('alter role %I nologin', v_role);
      perform pg_terminate_backend(pid, 5000) from pg_stat_activity where usename = v_role;
      execute format('grant %I to current_user', v_role); -- drop owned asks for it
      execute format('drop owned by %I', v_role);
      execute format('drop role %I', v_role);
      v_gone := v_gone + 1;
    exception when others then
      raise warning 'a job login could not be removed and is tried again at the next keeper: %', sqlerrm;
    end;
  end loop;
  return v_gone;
end
$$;

-- Supabase grants every new function in public to anon and authenticated.
do $$
declare
  v_function text;
  v_role text;
begin
  foreach v_function in array array[
    'public.job_company_id()',
    'public.app_open_job_login(uuid, integer, integer, text)',
    'public.app_close_job_logins(text)'
  ] loop
    execute format('revoke execute on function %s from public', v_function);
    foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
      if to_regrole(v_role) is not null then
        execute format('revoke execute on function %s from %I', v_function, v_role);
      end if;
    end loop;
  end loop;
end
$$;
grant execute on function public.job_company_id() to job_worker;
grant execute on function public.app_open_job_login(uuid, integer, integer, text) to service_role;
grant execute on function public.app_close_job_logins(text) to service_role;
