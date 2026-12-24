-- F109 — oversight: support windows, the access log and secret-read names
-- (Design 2, Design 10, C16).
--
-- Every table belongs to one company: it is created with company_id, has row
-- rules switched on in this same file, and its one policy compares company_id
-- with the company written in the signed-in session by public.app_company_id().
-- No table has a column for a secret value, a person's name or a contact
-- detail. Every statement is safe to apply twice: the second run creates and
-- changes nothing.
--
-- The three oversight tables are append only. The app is granted select only,
-- and a trigger refuses every update, delete and truncate for every role, so
-- no one through the app can change or delete a window, a log line or a
-- secret read. No secret value is ever written to them.

-- ---------------------------------------------------------------------------
-- Company state set by the admin console: frozen and the daily caps
-- ---------------------------------------------------------------------------

alter table public.companies add column if not exists frozen_at timestamptz;
alter table public.companies add column if not exists daily_jobs_cap integer check (daily_jobs_cap is null or daily_jobs_cap >= 0);
alter table public.companies add column if not exists daily_sandbox_seconds_cap bigint check (daily_sandbox_seconds_cap is null or daily_sandbox_seconds_cap >= 0);
alter table public.companies add column if not exists daily_pictures_cap integer check (daily_pictures_cap is null or daily_pictures_cap >= 0);

-- ---------------------------------------------------------------------------
-- A frozen company has no live row rule: its sessions, its worker and its
-- jobs read and write nothing (F109-A4). One security definer helper reads
-- the frozen flag without going through the row rules of companies itself.
-- ---------------------------------------------------------------------------

create or replace function public.app_company_is_frozen(p_company_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.companies c
    where c.company_id = p_company_id and c.frozen_at is not null
  );
$$;
revoke all on function public.app_company_is_frozen(uuid) from public;
grant execute on function public.app_company_is_frozen(uuid) to authenticated, worker;

-- Same answer as 0001_core.sql, with frozen companies failing closed.
create or replace function public.app_company_id()
returns uuid
language plpgsql
stable
as $$
declare
  claim text;
  v_company uuid;
begin
  claim := coalesce(
    auth.jwt() -> 'app_metadata' ->> 'company_id',
    auth.jwt() ->> 'company_id'
  );
  v_company := nullif(claim, '')::uuid;
  if v_company is null or public.app_company_is_frozen(v_company) then
    return null;
  end if;
  return v_company;
end
$$;

-- Same answer as 0002_walls.sql, with frozen companies failing closed.
create or replace function public.worker_company_id()
returns uuid
language plpgsql
stable
as $$
declare
  v_company uuid;
begin
  v_company := nullif(coalesce(
    nullif(current_setting('app.worker_company_id', true), ''),
    nullif(current_setting('app.company_id', true), '')
  ), '')::uuid;
  if v_company is null or public.app_company_is_frozen(v_company) then
    return null;
  end if;
  return v_company;
end
$$;
revoke execute on function public.worker_company_id() from public;
grant execute on function public.worker_company_id() to worker;

-- ---------------------------------------------------------------------------
-- Oversight: support_windows, access_log, secret_reads (append only)
-- ---------------------------------------------------------------------------

create table if not exists public.support_windows (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  support_account text not null check (support_account ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  reason text not null check (char_length(reason) between 1 and 500),
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at = started_at + interval '60 minutes'),
  unique (id, company_id)
);
create index if not exists support_windows_company_started_idx on public.support_windows (company_id, started_at desc);
create index if not exists support_windows_account_idx on public.support_windows (support_account, expires_at desc);
alter table public.support_windows enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'support_windows' and policyname = 'support_windows_company_read'
  ) then
    execute $policy$create policy support_windows_company_read on public.support_windows for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
end
$$;

create table if not exists public.access_log (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  occurred_at timestamptz not null default now(),
  actor_kind text not null check (actor_kind in ('support', 'admin', 'system')),
  actor_id text not null check (actor_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  action text not null check (action in (
    'window_opened', 'screen_viewed', 'company_created', 'pairing_code_made',
    'app_switched', 'caps_set', 'freeze'
  )),
  window_id uuid references public.support_windows(id) on delete restrict,
  screen text check (screen is null or char_length(screen) between 1 and 200),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object')
);
create index if not exists access_log_company_time_idx on public.access_log (company_id, occurred_at desc);
create index if not exists access_log_window_idx on public.access_log (window_id) where window_id is not null;
alter table public.access_log enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'access_log' and policyname = 'access_log_company_read'
  ) then
    execute $policy$create policy access_log_company_read on public.access_log for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
end
$$;

create table if not exists public.secret_reads (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  job_id uuid,
  reader text not null check (reader ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  secret_name text not null check (secret_name ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  read_at timestamptz not null default now()
);
create index if not exists secret_reads_company_time_idx on public.secret_reads (company_id, read_at desc);
alter table public.secret_reads enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'secret_reads' and policyname = 'secret_reads_company_read'
  ) then
    execute $policy$create policy secret_reads_company_read on public.secret_reads for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
end
$$;

-- The app may read the oversight tables of its own company; it may never
-- change or delete them. Writes for the admin console go through the two
-- functions below on the server and the append-only rule below still holds.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public.support_windows, public.access_log, public.secret_reads from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert on public.support_windows, public.access_log, public.secret_reads to service_role';
  end if;
end
$$;
revoke insert, update, delete, truncate on public.support_windows, public.access_log, public.secret_reads from authenticated, worker;
grant select on public.support_windows, public.access_log, public.secret_reads to authenticated, worker;

-- The engine's worker reads the oversight rows of the one company it named for
-- this transaction and never writes them: the log stays append only. This is
-- the same read-only worker access as the five ownership and sign-in tables in
-- 0002_walls.sql; app_apply_walls() skips these append-only tables, so their
-- read-only rules are written here.
do $$
declare
  t text;
begin
  foreach t in array array['support_windows', 'access_log', 'secret_reads'] loop
    if not exists (
      select 1 from pg_policies
      where schemaname = 'public' and tablename::text = t and policyname::text = t || '_worker_read'
    ) then
      execute format(
        'create policy %I on public.%I for select to worker using (company_id = public.worker_company_id())',
        t || '_worker_read', t
      );
    end if;
  end loop;
end
$$;

-- Append-only rule (F109-A3): no role can change, delete or truncate an
-- oversight row through the database, including the server's own key.
create or replace function public.app_oversight_append_only()
returns trigger
language plpgsql
as $$
begin
  raise exception 'the access log cannot be changed or deleted';
end
$$;

do $$
declare
  t text;
begin
  foreach t in array array['support_windows', 'access_log', 'secret_reads'] loop
    if not exists (
      select 1 from pg_trigger
      where tgname::text = t || '_append_only_change'
        and tgrelid = format('public.%I', t)::regclass
    ) then
      execute format(
        'create trigger %I before update or delete on public.%I for each row execute function public.app_oversight_append_only()',
        t || '_append_only_change', t
      );
    end if;
    if not exists (
      select 1 from pg_trigger
      where tgname::text = t || '_append_only_truncate'
        and tgrelid = format('public.%I', t)::regclass
    ) then
      execute format(
        'create trigger %I before truncate on public.%I for each statement execute function public.app_oversight_append_only()',
        t || '_append_only_truncate', t
      );
    end if;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Session claims: a support account gets a company only through an open
-- window, and a frozen company gets no company or role claim (F109-A1, A4)
-- ---------------------------------------------------------------------------

-- Same hook as 0002_walls.sql, with two additions: a BlackCEO support account
-- (no membership) is stamped with the company of its open window only, as the
-- read-only role support; and a frozen company gets no claim, so no new sign-in
-- is issued for it.
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb;
  v_user_id uuid;
  v_requested uuid;
  v_company_id uuid;
  v_company_role text;
begin
  claims := coalesce(event -> 'claims', '{}'::jsonb);

  begin
    v_user_id := nullif(event ->> 'user_id', '')::uuid;
    v_requested := nullif(coalesce(
      claims -> 'app_metadata' ->> 'chosen_company_id',
      claims -> 'app_metadata' ->> 'company_id',
      claims -> 'user_metadata' ->> 'chosen_company_id'
    ), '')::uuid;
  exception when invalid_text_representation then
    v_user_id := null;
    v_requested := null;
  end;

  if v_user_id is not null then
    if v_requested is not null then
      select m.company_id, m.role
        into v_company_id, v_company_role
        from public.memberships m
       where m.user_id = v_user_id
         and m.company_id = v_requested;
    elsif (select count(*) from public.memberships m where m.user_id = v_user_id) = 1 then
      select m.company_id, m.role
        into v_company_id, v_company_role
        from public.memberships m
       where m.user_id = v_user_id;
    end if;

    -- F109: a support account with no membership gets one company only while
    -- its window is open, and only as the read-only role support.
    if v_company_id is null then
      select w.company_id
        into v_company_id
        from public.support_windows w
       where w.support_account = v_user_id::text
         and w.started_at <= now()
         and w.expires_at > now()
         and not public.app_company_is_frozen(w.company_id)
       order by w.started_at desc
       limit 1;
      if v_company_id is not null then
        v_company_role := 'support';
      end if;
    end if;

    -- F109: a frozen company cannot sign in; it gets no company and no role.
    if v_company_id is not null and public.app_company_is_frozen(v_company_id) then
      v_company_id := null;
      v_company_role := null;
    end if;
  end if;

  claims := jsonb_set(
    claims,
    '{app_metadata}',
    case when jsonb_typeof(claims -> 'app_metadata') = 'object' then claims -> 'app_metadata' else '{}'::jsonb end,
    true
  );
  if v_company_id is not null then
    claims := jsonb_set(claims, '{app_metadata,company_id}', to_jsonb(v_company_id::text), true);
    claims := jsonb_set(claims, '{app_metadata,company_role}', to_jsonb(v_company_role), true);
  else
    claims := claims #- '{app_metadata,company_id}';
    claims := claims #- '{app_metadata,company_role}';
    claims := claims - 'company_id';
  end if;

  return jsonb_set(event, '{claims}', claims, true);
end
$$;

revoke all on function public.custom_access_token_hook(jsonb) from public;
grant usage on schema public to supabase_auth_admin;
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;
grant select on public.memberships to supabase_auth_admin;

-- ---------------------------------------------------------------------------
-- Admin functions (server only; the page and its routes check the named
-- BlackCEO account and the second sign-in step before calling them)
-- ---------------------------------------------------------------------------

-- Open one 60-minute, read-only support window and write it to the log in one
-- step. The reason is required and the window always ends after 60 minutes.
create or replace function public.app_open_support_window(
  p_window_id uuid,
  p_company_id uuid,
  p_support_account text,
  p_reason text,
  p_started_at timestamptz,
  p_expires_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_frozen_at timestamptz;
begin
  select frozen_at into v_frozen_at from public.companies where company_id = p_company_id;
  if not found then
    raise exception 'company not found';
  end if;
  if v_frozen_at is not null then
    raise exception 'company is frozen';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) < 1 or char_length(p_reason) > 500 then
    raise exception 'a support window needs a reason of 1 to 500 characters';
  end if;
  insert into public.support_windows (id, company_id, support_account, reason, started_at, expires_at)
  values (p_window_id, p_company_id, p_support_account, p_reason, p_started_at, p_expires_at);
  insert into public.access_log (company_id, occurred_at, actor_kind, actor_id, action, window_id, screen, detail)
  values (p_company_id, p_started_at, 'support', p_support_account, 'window_opened', p_window_id, null,
          jsonb_build_object('reason', p_reason));
end
$$;

-- Freeze one company (F109-A4): destroy its stored secrets in Vault, stop its
-- jobs, close its sign-ins (the hook above issues it no claim and its paired
-- boxes are revoked), and delete no campaign record. Safe to run twice.
create or replace function public.app_freeze_company(
  p_company_id uuid,
  p_actor text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_frozen_at timestamptz;
  v_was_frozen boolean;
  v_jobs integer := 0;
  v_boxes integer := 0;
  v_codes integer := 0;
  v_secrets integer := 0;
begin
  select frozen_at into v_frozen_at from public.companies where company_id = p_company_id;
  if not found then
    raise exception 'company not found';
  end if;
  v_was_frozen := v_frozen_at is not null;

  update public.companies
     set app_on = false,
         frozen_at = coalesce(frozen_at, v_now)
   where company_id = p_company_id
   returning frozen_at into v_frozen_at;

  update public.jobs
     set state = 'stopped',
         waiting_on = null,
         lease_expires_at = null,
         stop_requested = true,
         reason = 'company frozen',
         updated_at = v_now
   where company_id = p_company_id
     and state in ('queued', 'running', 'waiting');
  get diagnostics v_jobs = row_count;

  update public.paired_boxes
     set revoked_at = coalesce(revoked_at, v_now)
   where company_id = p_company_id
     and revoked_at is null;
  get diagnostics v_boxes = row_count;

  update public.pairing_codes
     set used_at = coalesce(used_at, v_now)
   where company_id = p_company_id
     and used_at is null;
  get diagnostics v_codes = row_count;

  -- Stored client secrets live in Supabase Vault (F104) under names that carry
  -- the company id. The value is never read here, only destroyed. A throwaway
  -- test database without Vault skips this step.
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'vault' and table_name = 'secrets'
  ) then
    execute 'delete from vault.secrets where name like $1 or coalesce(description, '''') like $1'
      using '%' || p_company_id::text || '%';
    get diagnostics v_secrets = row_count;
  end if;

  if not v_was_frozen then
    insert into public.access_log (company_id, occurred_at, actor_kind, actor_id, action, screen, detail)
    values (p_company_id, v_now, 'admin', p_actor, 'freeze', null,
            jsonb_build_object(
              'secrets_destroyed', v_secrets,
              'jobs_stopped', v_jobs,
              'boxes_revoked', v_boxes,
              'pairing_codes_closed', v_codes,
              'campaigns_deleted', 0
            ));
  end if;

  return jsonb_build_object(
    'company_id', p_company_id,
    'frozen_at', to_char(v_frozen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'secrets_destroyed', v_secrets,
    'jobs_stopped', v_jobs,
    'boxes_revoked', v_boxes,
    'pairing_codes_closed', v_codes,
    'campaigns_deleted', 0,
    'already_frozen', v_was_frozen
  );
end
$$;

-- The two admin functions are for the server's key only: no signed-in browser
-- session may call them.
revoke all on function public.app_open_support_window(uuid, uuid, text, text, timestamptz, timestamptz) from public;
revoke all on function public.app_freeze_company(uuid, text) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.app_open_support_window(uuid, uuid, text, text, timestamptz, timestamptz) to service_role';
    execute 'grant execute on function public.app_freeze_company(uuid, text) to service_role';
  end if;
end
$$;
