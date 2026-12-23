-- ENGINESTORE — where the engine and the screens meet (Design 3, C02, C13).
--
-- The pinned engine's store makes its own tables in schema ufa as the worker,
-- which owns them. This file lets a signed-in session read its own company's
-- rows there and nothing else, lets the server key read and write them, and
-- adds the small table that keeps one conversation's turn state between turns.
-- Supabase must also list ufa under API -> Exposed schemas.
--
-- Every statement is safe to apply twice: the second run creates and changes
-- nothing.

-- A migration user that is not a superuser (Supabase's postgres) must belong
-- to worker to make its schema and to put row rules on the tables it owns.
-- worker itself still belongs to no role.
do $$
begin
  if not pg_has_role(current_user, 'worker', 'usage') then
    execute format('grant worker to %I', current_user);
  end if;
end
$$;

create schema if not exists ufa authorization worker;
grant usage, create on schema ufa to worker;
grant usage on schema ufa to authenticated, service_role;

-- The session half of the engine tables' walls. The engine makes its tables
-- after migrations run, so the cloud connection calls this again as soon as
-- they exist (engine/host/store_conn/cloud.py).
create or replace function public.app_engine_walls()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_table text;
begin
  for v_table in
    select c.relname::text
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid
    where n.nspname = 'ufa' and c.relkind = 'r'
      and a.attname = 'client_id' and not a.attisdropped
    order by c.relname
  loop
    if not exists (
      select 1 from pg_policies
      where schemaname = 'ufa' and tablename = v_table and policyname = 'engine_session_read'
    ) then
      execute format(
        'create policy engine_session_read on ufa.%I for select to authenticated using (client_id = public.app_company_id()::text)',
        v_table
      );
    end if;
    execute format('grant select on ufa.%I to authenticated', v_table);
    execute format('grant select, insert, update, delete on ufa.%I to service_role', v_table);
  end loop;
  perform public.app_live_attach_events();
end
$$;

revoke execute on function public.app_engine_walls() from public;
grant execute on function public.app_engine_walls() to worker;
select public.app_engine_walls();

-- One conversation's turn state, written by the engine's worker only. It
-- carries the same rules app_apply_walls() would add, as 0006_files.sql does:
-- calling that function here would hand the worker back the daily_usage writes
-- that 0003_jobs.sql takes away.
create table if not exists public.turn_states (
  company_id uuid not null references public.companies(company_id) on delete restrict,
  state_key text not null check (char_length(state_key) between 1 and 300),
  state jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (company_id, state_key)
);
alter table public.turn_states enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'turn_states' and policyname = 'turn_states_company_isolation'
  ) then
    execute $policy$create policy turn_states_company_isolation on public.turn_states for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'turn_states' and policyname = 'turn_states_write_roles_insert'
  ) then
    execute $policy$create policy turn_states_write_roles_insert on public.turn_states as restrictive for insert to authenticated with check (public.app_role() in ('owner', 'member'))$policy$;
    execute $policy$create policy turn_states_write_roles_update on public.turn_states as restrictive for update to authenticated using (public.app_role() in ('owner', 'member')) with check (public.app_role() in ('owner', 'member'))$policy$;
    execute $policy$create policy turn_states_write_roles_delete on public.turn_states as restrictive for delete to authenticated using (public.app_role() in ('owner', 'member'))$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'turn_states' and policyname = 'turn_states_worker_isolation'
  ) then
    execute $policy$create policy turn_states_worker_isolation on public.turn_states for all to worker using (company_id = public.worker_company_id()) with check (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;
revoke insert, update, delete, truncate on public.turn_states from authenticated;
grant select on public.turn_states to authenticated;
grant select, insert, update, delete on public.turn_states to worker;

-- Supabase grants every new function in schema public to anon and authenticated
-- by default privileges, so a revoke from public alone leaves the definer
-- functions of 0002 to 0011 open to anyone. Only the exact grants to worker,
-- service_role and supabase_auth_admin stay. app_company_id() asks
-- app_company_is_frozen() as the signed-in session, so that one grant stays too.
grant execute on function public.app_live_attach_events() to worker;
do $$
declare
  v_function regprocedure;
begin
  for v_function in
    select p.oid::regprocedure
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prosecdef
    order by p.oid
  loop
    execute format('revoke execute on function %s from public', v_function);
    if v_function <> 'public.app_company_is_frozen(uuid)'::regprocedure then
      execute format('revoke execute on function %s from authenticated', v_function);
    end if;
    if to_regrole('anon') is not null then
      execute format('revoke execute on function %s from anon', v_function);
    end if;
  end loop;
end
$$;
