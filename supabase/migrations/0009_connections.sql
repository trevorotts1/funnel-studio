-- F112/F104 — connections tables and the model-key Vault bridge (CF-3, CF-4).
--
-- model_connections and caf_connections hold names, states and times only: no
-- table or log row has a column for a secret value. Model key values live ONLY
-- in Supabase Vault, under deterministic per-company names written by
-- app_connection_secret_name (<company id>:<key name>; never the value).
-- app_connection_secret_put/remove/read are the only functions that touch
-- those values and only the server key (service_role) may call them.
--
-- Row rules follow the company walls in 0002_walls.sql: every row carries
-- company_id and is visible only for public.app_company_id() (signed-in) or
-- public.worker_company_id() (worker, read only). Like 0008_vault.sql, these
-- tables keep their own narrow rules so the worker can read but never write
-- them and a signed-in session cannot delete model connections.
--
-- Every statement is safe to apply twice: the second run creates and changes
-- nothing.

-- ---------------------------------------------------------------------------
-- Model connections: one row per company connection, key name only (CF-4)
-- ---------------------------------------------------------------------------

create table if not exists public.model_connections (
  connection_id text not null check (connection_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  connection_name text not null check (
    char_length(connection_name) between 1 and 120
    and position(E'\n' in connection_name) = 0
    and position(E'\r' in connection_name) = 0
  ),
  kind text not null check (kind in ('9router_style', 'provider_style')),
  address text not null check (
    char_length(address) between 1 and 500
    and address ~ '^https?://[^[:space:]@]+$'
  ),
  key_name text not null check (key_name ~ '^[A-Z][A-Z0-9_]{1,79}$'),
  chosen boolean not null default false,
  healthy boolean not null default false,
  last_passed_at timestamptz,
  primary key (company_id, connection_id)
);
alter table public.model_connections enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'model_connections' and policyname = 'model_connections_company_isolation'
  ) then
    execute $policy$create policy model_connections_company_isolation on public.model_connections for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'model_connections' and policyname = 'model_connections_write_roles_insert'
  ) then
    execute $policy$create policy model_connections_write_roles_insert on public.model_connections as restrictive for insert to authenticated with check (public.app_role() in ('owner', 'member'))$policy$;
    execute $policy$create policy model_connections_write_roles_update on public.model_connections as restrictive for update to authenticated using (public.app_role() in ('owner', 'member')) with check (public.app_role() in ('owner', 'member'))$policy$;
  end if;
end
$$;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'model_connections' and policyname = 'model_connections_worker_read'
  ) then
    execute $policy$create policy model_connections_worker_read on public.model_connections for select to worker using (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;
-- Supabase grants new tables in public to authenticated by default.
revoke delete, truncate on public.model_connections from authenticated;
grant select, insert, update on public.model_connections to authenticated;
grant select on public.model_connections to worker;

-- ---------------------------------------------------------------------------
-- Convert & Flow link: state and times only (CF-4, same shape as 0008_vault)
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
end
$$;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'caf_connections' and policyname = 'caf_connections_worker_read'
  ) then
    execute $policy$create policy caf_connections_worker_read on public.caf_connections for select to worker using (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;
grant select on public.caf_connections to authenticated;
grant select on public.caf_connections to worker;
grant select, insert, update, delete on public.caf_connections to service_role;

-- ---------------------------------------------------------------------------
-- Model-key Vault bridge (CF-3): deterministic per-company name, never a value
-- ---------------------------------------------------------------------------

create or replace function public.app_connection_secret_name(p_company_id uuid, p_name text)
returns text
language sql
immutable
as $$
  select 'app_connection:' || p_company_id::text || ':' || p_name;
$$;

create or replace function public.app_connection_check_name(p_name text)
returns text
language plpgsql
immutable
as $$
begin
  if p_name is null or p_name !~ '^[A-Z][A-Z0-9_]{1,79}$' then
    raise exception 'app_connection_key_name_invalid' using errcode = '22023';
  end if;
  return p_name;
end
$$;

create or replace function public.app_connection_secret_put(p_company_id uuid, p_name text, p_value text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text;
  v_id uuid;
begin
  if p_company_id is null then
    raise exception 'app_connection_company_id_required' using errcode = '22023';
  end if;
  if p_value is null
     or char_length(p_value) < 1
     or char_length(p_value) > 8192
     or position(E'\n' in p_value) > 0
     or position(E'\r' in p_value) > 0 then
    raise exception 'app_connection_key_value_invalid' using errcode = '22023';
  end if;
  v_name := public.app_connection_secret_name(p_company_id, public.app_connection_check_name(p_name));
  select s.id into v_id from vault.secrets s where s.name = v_name;
  if v_id is null then
    perform vault.create_secret(p_value, v_name, 'Model connection key');
  else
    perform vault.update_secret(v_id, p_value, v_name, 'Model connection key');
  end if;
end
$$;

create or replace function public.app_connection_secret_remove(p_company_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text;
begin
  if p_company_id is null then
    raise exception 'app_connection_company_id_required' using errcode = '22023';
  end if;
  v_name := public.app_connection_secret_name(p_company_id, public.app_connection_check_name(p_name));
  delete from vault.secrets s where s.name = v_name;
end
$$;

create or replace function public.app_connection_secret_read(p_company_id uuid, p_name text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text;
  v_secret text;
begin
  if p_company_id is null then
    raise exception 'app_connection_company_id_required' using errcode = '22023';
  end if;
  v_name := public.app_connection_secret_name(p_company_id, public.app_connection_check_name(p_name));
  select ds.decrypted_secret into v_secret
    from vault.decrypted_secrets ds
   where ds.name = v_name;
  return v_secret;
end
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role alone calls the Vault bridge
-- ---------------------------------------------------------------------------

revoke all on function public.app_connection_secret_name(uuid, text) from public;
revoke all on function public.app_connection_check_name(text) from public;
revoke all on function public.app_connection_secret_put(uuid, text, text) from public;
revoke all on function public.app_connection_secret_remove(uuid, text) from public;
revoke all on function public.app_connection_secret_read(uuid, text) from public;

revoke all on function public.app_connection_secret_name(uuid, text) from authenticated, worker;
revoke all on function public.app_connection_check_name(text) from authenticated, worker;
revoke all on function public.app_connection_secret_put(uuid, text, text) from authenticated, worker;
revoke all on function public.app_connection_secret_remove(uuid, text) from authenticated, worker;
revoke all on function public.app_connection_secret_read(uuid, text) from authenticated, worker;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.app_connection_secret_name(uuid, text) from anon';
    execute 'revoke all on function public.app_connection_check_name(text) from anon';
    execute 'revoke all on function public.app_connection_secret_put(uuid, text, text) from anon';
    execute 'revoke all on function public.app_connection_secret_remove(uuid, text) from anon';
    execute 'revoke all on function public.app_connection_secret_read(uuid, text) from anon';
  end if;
end
$$;

grant execute on function public.app_connection_secret_put(uuid, text, text) to service_role;
grant execute on function public.app_connection_secret_remove(uuid, text) to service_role;
grant execute on function public.app_connection_secret_read(uuid, text) to service_role;
