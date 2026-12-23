-- F94 — company walls (Design 2, C02).
--
-- The session-claims hook, the worker's own database user, the approvals
-- table's owner-only decision rule and security_invoker views. 0001_core.sql
-- created the app's tables with company_id row rules; this file adds the
-- rules' other half: how the company and the role reach a session, how the
-- engine's worker names one company at a time under the same row rules, and
-- the views the app reads. Every migration that creates a table must end
-- with select public.app_apply_walls(); (the append-only oversight tables in
-- 0007_oversight.sql are the one exception: they carry their own read-only
-- rules). Every statement is safe to apply twice: the second run creates and
-- changes nothing.

-- Roles are created only when missing, so Supabase's own roles are untouched.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'worker') then
    create role worker login nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    create role supabase_auth_admin nologin;
  end if;
end
$$;

-- The engine's worker is a plain database user: it may log in, owns nothing,
-- and can never skip row rules. Altered only when it differs: Supabase's
-- postgres user is no superuser and may not even repeat nosuperuser.
do $$
begin
  if exists (
    select 1 from pg_roles
    where rolname = 'worker' and (rolsuper or rolcreatedb or rolcreaterole or rolbypassrls or not rolcanlogin)
  ) then
    alter role worker login nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;
end
$$;
grant usage on schema public to worker;

-- The signed-in person's role inside the company named by app_company_id().
-- plpgsql, like app_company_id(), so the migration applies before Supabase's
-- auth schema exists in a throwaway test database.
create or replace function public.app_role()
returns text
language plpgsql
stable
as $$
declare
  v_role text;
begin
  v_role := coalesce(
    auth.jwt() -> 'app_metadata' ->> 'company_role',
    auth.jwt() -> 'app_metadata' ->> 'role'
  );
  return nullif(v_role, '');
end
$$;

-- The company the worker named at the start of its transaction, or null.
-- Both setting names are read so a connection may use either convention.
create or replace function public.worker_company_id()
returns uuid
language sql
stable
as $$
  select nullif(coalesce(
    nullif(current_setting('app.worker_company_id', true), ''),
    nullif(current_setting('app.company_id', true), '')
  ), '')::uuid;
$$;

-- Name one company for the rest of the current transaction. Null clears it.
create or replace function public.worker_set_company(p_company_id uuid)
returns uuid
language plpgsql
as $$
declare
  v_value text := coalesce(p_company_id::text, '');
begin
  perform set_config('app.worker_company_id', v_value, true);
  perform set_config('app.company_id', v_value, true);
  return p_company_id;
end
$$;

revoke execute on function public.worker_set_company(uuid) from public;
revoke execute on function public.worker_company_id() from public;
grant execute on function public.worker_set_company(uuid) to worker;
grant execute on function public.worker_company_id() to worker;

-- Supabase's custom access token hook: before a session is issued, read the
-- person's memberships and put the chosen company and its role into
-- app_metadata (which a user cannot change). A person in two companies gets
-- one company per session: the chosen one when named, the only one when there
-- is just one, and nothing (fail closed) when a choice is missing or is not a
-- membership.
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
-- Approvals: only the owner's session can write a decision (Design 2, F94-A5)
-- ---------------------------------------------------------------------------

create table if not exists public.approvals (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  approval_id text not null check (approval_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  location_id text not null check (location_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  run_id text not null check (run_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'),
  request jsonb not null check (
    jsonb_typeof(request) = 'object'
    and request ? 'kind'
    and request ->> 'kind' in (
      'plan_build', 'paid_asset_budget', 'publish', 'automation_write',
      'traffic_routing', 'paid_launch', 'report_delivery'
    )
  ),
  status text not null default 'pending' check (
    status in ('pending', 'approved', 'changes_requested', 'revoked', 'superseded', 'expired')
  ),
  decided_by jsonb check (
    decided_by is null or (
      jsonb_typeof(decided_by) = 'object'
      and decided_by ->> 'kind' = 'owner'
      and coalesce(decided_by ->> 'id', '') ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$'
    )
  ),
  decided_at timestamptz,
  decided_in text check (decided_in is null or decided_in in ('chat', 'command_center', 'terminal', 'app')),
  publish_detail jsonb check (publish_detail is null or jsonb_typeof(publish_detail) = 'object'),
  created_at timestamptz not null default now(),
  unique (company_id, approval_id),
  check (status <> 'pending' or (decided_by is null and decided_at is null and decided_in is null)),
  check (status not in ('approved', 'changes_requested') or (decided_by is not null and decided_at is not null and decided_in is not null)),
  check (publish_detail is null or request ->> 'kind' = 'publish'),
  check ((request ->> 'kind') is distinct from 'publish' or publish_detail is not null)
);
create index if not exists approvals_company_status_idx on public.approvals (company_id, status);
alter table public.approvals enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_company_read'
  ) then
    execute $policy$create policy approvals_company_read on public.approvals for select to authenticated using (company_id = public.app_company_id())$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_company_ask'
  ) then
    execute $policy$create policy approvals_company_ask on public.approvals for insert to authenticated with check (company_id = public.app_company_id() and public.app_role() in ('owner', 'member') and status = 'pending' and decided_by is null and decided_at is null and decided_in is null)$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_owner_decide'
  ) then
    execute $policy$create policy approvals_owner_decide on public.approvals for update to authenticated using (company_id = public.app_company_id() and public.app_role() = 'owner') with check (company_id = public.app_company_id() and public.app_role() = 'owner')$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_worker_read'
  ) then
    execute $policy$create policy approvals_worker_read on public.approvals for select to worker using (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'approvals' and policyname = 'approvals_worker_ask'
  ) then
    execute $policy$create policy approvals_worker_ask on public.approvals for insert to worker with check (company_id = public.worker_company_id() and status = 'pending' and decided_by is null and decided_at is null and decided_in is null)$policy$;
  end if;
end
$$;

-- Authenticated sessions may read, ask (a pending row only) and, for the owner
-- alone, decide. No session and no worker may delete an approval; the worker
-- may read and ask but never update a decision.
grant select, insert, update on public.approvals to authenticated;
grant select, insert on public.approvals to worker;

-- ---------------------------------------------------------------------------
-- The engine's worker reads and writes one company at a time (F94-A2)
-- ---------------------------------------------------------------------------

-- Every table gets two more row rules and the worker its own access:
--  * signed-in writes are for owners and members only (support stays read-only,
--    and a session with no role or an unknown role writes nothing);
--  * the worker gets one company rule with the same comparison as the signed-in
--    person's rule (approvals keeps its narrower select and insert rules above),
--    and matches no row when it has named no company.
-- The five ownership and sign-in tables are read-only to the worker, so an
-- engine bug cannot change a role, pair a box or switch a company on.
-- Later migrations that create a table call this function at their end
-- (select public.app_apply_walls();) so the new table gets the same rules.
create or replace function public.app_apply_walls()
returns void
language plpgsql
as $$
declare
  t record;
  v_read_only boolean;
begin
  for t in
    select c.oid, c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
    order by c.relname
  loop
    if exists (
      select 1 from pg_attribute a
      where a.attrelid = t.oid
        and a.attname = 'company_id'
        and a.attnum > 0
        and not a.attisdropped
    ) then
      -- 0007's oversight tables are append only: 0007 gives them their own
      -- read-only rules for authenticated and worker, so a later run of this
      -- function must not add write rules or worker write access to them. The
      -- two connection tables (0008, 0009) are read-only to the worker too.
      if t.relname::text in ('support_windows', 'access_log', 'secret_reads', 'caf_connections', 'model_connections') then
        continue;
      end if;

      if not exists (
        select 1 from pg_policies
        where schemaname::text = 'public'
          and tablename::text = t.relname::text
          and policyname::text = t.relname::text || '_write_roles_insert'
      ) then
        execute format(
          'create policy %I on public.%I as restrictive for insert to authenticated with check (public.app_role() in (''owner'', ''member''))',
          t.relname || '_write_roles_insert', t.relname
        );
        execute format(
          'create policy %I on public.%I as restrictive for update to authenticated using (public.app_role() in (''owner'', ''member'')) with check (public.app_role() in (''owner'', ''member''))',
          t.relname || '_write_roles_update', t.relname
        );
        execute format(
          'create policy %I on public.%I as restrictive for delete to authenticated using (public.app_role() in (''owner'', ''member''))',
          t.relname || '_write_roles_delete', t.relname
        );
      end if;

      if t.relname::text <> 'approvals' then
        v_read_only := t.relname::text in ('companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes');
        if not exists (
          select 1 from pg_policies
          where schemaname::text = 'public'
            and tablename::text = t.relname::text
            and policyname::text = t.relname::text || '_worker_isolation'
        ) then
          if v_read_only then
            execute format(
              'create policy %I on public.%I for select to worker using (company_id = public.worker_company_id())',
              t.relname || '_worker_isolation', t.relname
            );
          else
            execute format(
              'create policy %I on public.%I for all to worker using (company_id = public.worker_company_id()) with check (company_id = public.worker_company_id())',
              t.relname || '_worker_isolation', t.relname
            );
          end if;
        end if;
        if v_read_only then
          execute format('grant select on public.%I to worker', t.relname);
        else
          execute format('grant select, insert, update, delete on public.%I to worker', t.relname);
        end if;
      end if;
    end if;
  end loop;
end
$$;

revoke execute on function public.app_apply_walls() from public;
select public.app_apply_walls();

-- The five ownership and sign-in tables are written only by the three server
-- places that hold the server key, so every signed-in session reads them and
-- writes nothing. Both the revoke and the rules are needed: on Supabase new
-- tables in public are granted to authenticated by default privileges, so the
-- rule is what holds there; on a plain database the revoke holds.
do $$
declare
  t text;
begin
  foreach t in array array['companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes'] loop
    execute format('revoke insert, update, delete, truncate on public.%I from authenticated', t);
    if not exists (
      select 1 from pg_policies
      where schemaname::text = 'public' and tablename::text = t and policyname::text = t || '_server_only_insert'
    ) then
      execute format('create policy %I on public.%I as restrictive for insert to authenticated with check (false)', t || '_server_only_insert', t);
      execute format('create policy %I on public.%I as restrictive for update to authenticated using (false) with check (false)', t || '_server_only_update', t);
      execute format('create policy %I on public.%I as restrictive for delete to authenticated using (false)', t || '_server_only_delete', t);
    end if;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Views obey the row rules of their tables (F94-A3)
-- ---------------------------------------------------------------------------

-- Waiting on you: the pending approvals of one company.
create or replace view public.approval_queue
with (security_invoker = true) as
select id, company_id, approval_id, location_id, run_id, request, status, created_at
from public.approvals
where status = 'pending';

grant select on public.approval_queue to authenticated;
grant select on public.approval_queue to worker;

-- A chat with the run ids it is linked to.
create or replace view public.chat_overview
with (security_invoker = true) as
select
  c.id,
  c.company_id,
  c.title,
  c.state,
  c.last_activity_at,
  c.hidden,
  c.created_at,
  c.updated_at,
  coalesce(
    jsonb_agg(l.run_id order by l.linked_at, l.run_id) filter (where l.run_id is not null),
    '[]'::jsonb
  ) as campaign_run_ids
from public.chats c
left join public.chat_campaign_links l
  on l.chat_id = c.id and l.company_id = c.company_id
group by c.id, c.company_id, c.title, c.state, c.last_activity_at, c.hidden, c.created_at, c.updated_at;

grant select on public.chat_overview to authenticated;
grant select on public.chat_overview to worker;
