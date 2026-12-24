-- F94 — the company-wall test (Design 2, C02).
--
-- Run on a throwaway PostgreSQL database after 0001_core.sql and 0002_walls.sql
-- (and any later migration). It makes two companies and tries every table from
-- each side as a signed-in session, as the engine's worker, as a person in two
-- companies and as member, support and owner on an approval decision. It also
-- audits the schema: a table without row rules or a view without
-- security_invoker fails and names itself. Everything runs inside one
-- transaction that is rolled back, so nothing is left behind.

\set ON_ERROR_STOP on

begin;

-- ---------------------------------------------------------------------------
-- The throwaway database has no Supabase auth schema; stand in for auth.jwt().
-- On a database that already has it, it is left untouched.
-- ---------------------------------------------------------------------------

create schema if not exists auth;

do $auth_setup$
begin
  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'auth' and p.proname = 'jwt'
  ) then
    execute $fn$
      create function auth.jwt()
      returns jsonb
      language sql
      stable
      as $$
        select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
      $$
    $fn$;
  end if;
end
$auth_setup$;

grant usage on schema auth to authenticated, worker;
grant execute on function auth.jwt() to authenticated, worker;

-- ---------------------------------------------------------------------------
-- Test helpers and fixed fixture ids
-- ---------------------------------------------------------------------------

create schema if not exists wall_test;
grant usage on schema wall_test to authenticated, worker;

create or replace function wall_test.ok(p_msg text) returns void
language plpgsql as $$
begin
  raise notice 'ok - %', p_msg;
end;
$$;

create or replace function wall_test.require(p_ok boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'WALL FAIL: %', p_msg;
  end if;
end;
$$;

-- Claim JSON for a signed-in session (what Supabase's hook issues).
create or replace function wall_test.claims_json(p_company uuid, p_role text, p_user uuid) returns text
language sql immutable as $$
  select jsonb_build_object(
    'sub', p_user::text,
    'app_metadata', jsonb_strip_nulls(jsonb_build_object(
      'company_id', p_company::text,
      'company_role', p_role
    ))
  )::text;
$$;

-- Run p_sql as the current role and require a privilege/RLS refusal (42501).
create or replace function wall_test.expect_refused(p_sql text, p_label text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception
    when insufficient_privilege then
      return;
    when others then
      raise exception 'WALL FAIL: % raised % (%)', p_label, sqlstate, sqlerrm;
  end;
  raise exception 'WALL FAIL: % was allowed', p_label;
end;
$$;

-- Moving a company_id can also hit a foreign key or check constraint first;
-- any refusal means the row did not move.
create or replace function wall_test.expect_move_refused(p_sql text, p_label text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception
    when insufficient_privilege or foreign_key_violation or check_violation or unique_violation or not_null_violation then
      return;
    when others then
      raise exception 'WALL FAIL: % raised % (%)', p_label, sqlstate, sqlerrm;
  end;
  raise exception 'WALL FAIL: % was allowed', p_label;
end;
$$;

-- Run the audit against a planted object; the audit must fail and name it.
create or replace function wall_test.expect_audit_names(p_setup text[], p_cleanup text, p_object text, p_label text) returns void
language plpgsql as $$
declare
  v_passed boolean := false;
  v_msg text := '';
  v_stmt text;
begin
  foreach v_stmt in array p_setup loop
    execute v_stmt;
  end loop;
  begin
    perform wall_test.audit();
    v_passed := true;
  exception when others then
    v_msg := sqlerrm;
  end;
  begin
    execute p_cleanup;
  exception when others then
    null;
  end;
  if v_passed then
    raise exception 'WALL FAIL: F94-A3 % (%) passed the audit', p_label, p_object;
  end if;
  if v_msg not like 'WALL FAIL:%' or strpos(v_msg, p_object) = 0 then
    raise exception 'WALL FAIL: F94-A3 % (%) failed without naming itself: %', p_label, p_object, v_msg;
  end if;
  perform wall_test.ok(format('F94-A3 %s fails and names itself', p_label));
end;
$$;

create table wall_test.fixtures (
  table_name text primary key,
  pk_column text not null,
  a_id uuid not null,
  b_id uuid not null
);
grant select on wall_test.fixtures to authenticated, worker;

create table wall_test.hook_cases (
  case_name text primary key,
  claims jsonb not null
);

-- The wall audit: runs as the superuser; names the table or view that fails.
create or replace function wall_test.has_company_predicate(p_expr text, p_func text) returns boolean
language sql immutable as $$
  select coalesce(p_expr, '') ~* ('company_id\s*=\s*(public\.)?' || p_func || '\(\)');
$$;

create or replace function wall_test.audit() returns void
language plpgsql as $$
declare
  t record;
  p record;
  v_role text;
  v_cmd text;
  v_func text;
  v_ok boolean;
  v_has_company boolean;
  v_invoker boolean;
begin
  -- Tables: every public table has company_id, row rules on, no public/anon
  -- policy, and every granted command for authenticated and worker carries a
  -- company predicate.
  for t in
    select c.oid, c.relname, c.relrowsecurity
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    order by c.oid
  loop
    select exists (
      select 1
      from pg_attribute a
      join pg_type ty on ty.oid = a.atttypid
      where a.attrelid = t.oid
        and a.attname = 'company_id'
        and a.attnum > 0
        and not a.attisdropped
        and ty.typname = 'uuid'
    ) into v_has_company;
    if not v_has_company then
      raise exception 'WALL FAIL: table % has no company_id uuid column', t.relname;
    end if;

    if not t.relrowsecurity then
      raise exception 'WALL FAIL: table % has row level security off', t.relname;
    end if;

    for p in
      select * from pg_policies where schemaname::text = 'public' and tablename::text = t.relname::text
    loop
      if 'public'::name = any(p.roles) or 'anon'::name = any(p.roles) then
        raise exception 'WALL FAIL: table % policy % applies to public or anon', t.relname, p.policyname;
      end if;
    end loop;

    foreach v_role in array array['authenticated', 'worker'] loop
      v_func := case v_role when 'authenticated' then 'app_company_id' else 'worker_company_id' end;
      foreach v_cmd in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
        if has_table_privilege(v_role::name, format('public.%I', t.relname), v_cmd) then
          v_ok := false;
          for p in
            select *
            from pg_policies
            where schemaname::text = 'public'
              and tablename::text = t.relname::text
              and permissive = 'PERMISSIVE'
              and (v_role::name = any(roles) or 'public'::name = any(roles))
              and (cmd = v_cmd or cmd = 'ALL')
          loop
            if v_cmd = 'SELECT' then
              v_ok := v_ok or wall_test.has_company_predicate(p.qual, v_func);
            elsif v_cmd = 'INSERT' then
              v_ok := v_ok or wall_test.has_company_predicate(p.with_check, v_func);
            elsif v_cmd = 'UPDATE' then
              v_ok := v_ok or (
                wall_test.has_company_predicate(p.qual, v_func)
                and wall_test.has_company_predicate(coalesce(p.with_check, p.qual), v_func)
              );
            else
              v_ok := v_ok or wall_test.has_company_predicate(p.qual, v_func);
            end if;
          end loop;
          if not v_ok then
            raise exception 'WALL FAIL: table % has % privilege for % without a company row rule', t.relname, v_cmd, v_role;
          end if;
        end if;
      end loop;
    end loop;

    -- (a) Where authenticated still has a write command, a RESTRICTIVE rule
    -- must narrow it to owners and members (app_role()) or refuse it (false).
    foreach v_cmd in array array['INSERT', 'UPDATE', 'DELETE'] loop
      if has_table_privilege('authenticated'::name, format('public.%I', t.relname), v_cmd) then
        v_ok := false;
        for p in
          select *
          from pg_policies
          where schemaname::text = 'public'
            and tablename::text = t.relname::text
            and permissive = 'RESTRICTIVE'
            and (cmd = v_cmd or cmd = 'ALL')
            and ('authenticated'::name = any(roles) or 'public'::name = any(roles))
        loop
          v_ok := v_ok or (
            (v_cmd = 'DELETE' or coalesce(p.with_check, '') ~* 'app_role\(\)' or coalesce(p.with_check, '') ~* '^\s*\(?\s*false\s*\)?\s*$')
            and (v_cmd = 'INSERT' or coalesce(p.qual, '') ~* 'app_role\(\)' or coalesce(p.qual, '') ~* '^\s*\(?\s*false\s*\)?\s*$')
          );
        end loop;
        if not v_ok then
          raise exception 'WALL FAIL: table % has no owner-or-member write rule for %', t.relname, v_cmd;
        end if;
      end if;
    end loop;

    -- (b) Every table has a worker rule, unless the worker has no privilege on
    -- it and it is one of the five server-only ownership and sign-in tables.
    select exists (
      select 1
      from pg_policies
      where schemaname::text = 'public'
        and tablename::text = t.relname::text
        and 'worker'::name = any(roles)
    ) into v_ok;
    if not v_ok then
      v_ok := t.relname::text = any(array['companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes'])
        and not has_table_privilege('worker'::name, format('public.%I', t.relname), 'SELECT')
        and not has_table_privilege('worker'::name, format('public.%I', t.relname), 'INSERT')
        and not has_table_privilege('worker'::name, format('public.%I', t.relname), 'UPDATE')
        and not has_table_privilege('worker'::name, format('public.%I', t.relname), 'DELETE');
    end if;
    if not v_ok then
      raise exception 'WALL FAIL: table % has no worker rule', t.relname;
    end if;
  end loop;

  -- Views: every view is made with security_invoker; materialized views cannot
  -- obey row rules and are refused.
  for t in
    select c.relname, c.relkind, c.reloptions
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('v', 'm')
    order by c.relname
  loop
    if t.relkind = 'm' then
      raise exception 'WALL FAIL: materialized view % cannot obey row rules', t.relname;
    end if;
    select exists (
      select 1
      from unnest(coalesce(t.reloptions, array[]::text[])) o
      where o ~* '^security_invoker=(true|on|1)$'
    ) into v_invoker;
    if not v_invoker then
      raise exception 'WALL FAIL: view % does not use security_invoker', t.relname;
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Fixture data: two companies, five memberships, one row per table per company
-- ---------------------------------------------------------------------------

insert into public.companies (company_id, company_name) values
  ('11111111-1111-4111-8111-111111111111', 'Company A'),
  ('22222222-2222-4222-8222-222222222222', 'Company B');

insert into public.memberships (id, company_id, user_id, role) values
  ('0e000001-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', 'owner'),
  ('0e000002-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 'member'),
  ('0e000003-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 'owner'),
  ('0e000001-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'b0000000-0000-4000-8000-000000000001', 'owner'),
  ('0e000003-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'c0000000-0000-4000-8000-000000000001', 'member');

insert into public.paired_boxes (id, company_id, public_key, box_address) values
  ('10000001-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'test-public-key-company-a-000001', 'https://box-a.example.test'),
  ('10000001-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'test-public-key-company-b-000001', 'https://box-b.example.test');

insert into public.pairing_codes (id, company_id, code_hash, created_by, expires_at) values
  ('10000002-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'test-code-hash-company-a-000001', 'a0000000-0000-4000-8000-000000000001', now() + interval '5 minutes'),
  ('10000002-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'test-code-hash-company-b-000001', 'b0000000-0000-4000-8000-000000000001', now() + interval '5 minutes');

insert into public.used_passes (id, company_id, pass_id, box_id, owner_id, issued_at, expires_at) values
  ('10000003-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'pass-company-a-000001', '10000001-1111-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', now(), now() + interval '1 minute'),
  ('10000003-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'pass-company-b-000001', '10000001-2222-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', now(), now() + interval '1 minute');

insert into public.chats (id, company_id, title) values
  ('10000004-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'Company A chat'),
  ('10000004-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'Company B chat');

insert into public.turns (id, company_id, chat_id, seq, role, text, request_key, origin_tag) values
  ('10000005-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '10000004-1111-4000-8000-000000000001', 1, 'owner', 'Hello from company A', 'request-company-a-000001', 'studio:10000004-1111-4000-8000-000000000001'),
  ('10000005-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '10000004-2222-4000-8000-000000000002', 1, 'owner', 'Hello from company B', 'request-company-b-000001', 'studio:10000004-2222-4000-8000-000000000002');

insert into public.chat_campaign_links (id, company_id, chat_id, run_id) values
  ('10000006-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '10000004-1111-4000-8000-000000000001', 'run-company-a-000001'),
  ('10000006-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '10000004-2222-4000-8000-000000000002', 'run-company-b-000001');

insert into public.dashboards (id, company_id, dashboard_name) values
  ('10000007-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'Main'),
  ('10000007-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'Main');

insert into public.notes (id, company_id, scope, text, author_id) values
  ('10000008-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'company', 'Company A rule', 'a0000000-0000-4000-8000-000000000001'),
  ('10000008-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'company', 'Company B rule', 'b0000000-0000-4000-8000-000000000001');

insert into public.screen_prefs (id, company_id, user_id) values
  ('10000009-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001'),
  ('10000009-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'b0000000-0000-4000-8000-000000000001');

insert into public.answer_marks (id, company_id, turn_id, user_id, mark) values
  ('1000000a-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '10000005-1111-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'up'),
  ('1000000a-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '10000005-2222-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'up');

insert into public.knowledge_files (id, company_id, kind, file_name) values
  ('1000000b-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'offer', 'offer-a.pdf'),
  ('1000000b-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'offer', 'offer-b.pdf');

insert into public.queued_messages (id, company_id, chat_id, text, request_key) values
  ('1000000c-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '10000004-1111-4000-8000-000000000001', 'Queued for company A', 'queue-company-a-000001'),
  ('1000000c-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '10000004-2222-4000-8000-000000000002', 'Queued for company B', 'queue-company-b-000001');

insert into public.jobs (id, company_id, kind, request_key) values
  ('1000000f-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'light', 'fixture-job-company-a-000001'),
  ('1000000f-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'light', 'fixture-job-company-b-000001');

insert into public.job_heartbeats (id, company_id, job_id, beat_at, lease_expires_at) values
  ('10000010-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '1000000f-1111-4000-8000-000000000001', now(), now() + interval '1 minute'),
  ('10000010-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '1000000f-2222-4000-8000-000000000002', now(), now() + interval '1 minute');

insert into public.daily_usage (id, company_id, day) values
  ('10000011-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', date '2026-12-20'),
  ('10000011-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', date '2026-12-20');

insert into public.support_windows (id, company_id, support_account, reason, started_at, expires_at) values
  ('10000012-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'fixture_support', 'Fixture window A', now(), now() + interval '60 minutes'),
  ('10000012-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'fixture_support', 'Fixture window B', now(), now() + interval '60 minutes');

insert into public.access_log (id, company_id, actor_kind, actor_id, action, window_id) values
  ('10000013-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'support', 'fixture_support', 'window_opened', '10000012-1111-4000-8000-000000000001'),
  ('10000013-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'support', 'fixture_support', 'window_opened', '10000012-2222-4000-8000-000000000002');

insert into public.secret_reads (id, company_id, job_id, reader, secret_name) values
  ('10000014-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '1000000f-1111-4000-8000-000000000001', 'engine', 'fixture_secret'),
  ('10000014-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '1000000f-2222-4000-8000-000000000002', 'engine', 'fixture_secret');

insert into public.files (id, company_id, storage_path, file_name, mime_type, bytes, kind) values
  ('10000015-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111/fixture-a.pdf', 'fixture-a.pdf', 'application/pdf', 1, 'upload'),
  ('10000015-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '22222222-2222-4222-8222-222222222222/fixture-b.pdf', 'fixture-b.pdf', 'application/pdf', 1, 'upload');

insert into public.caf_connections (company_id) values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');

insert into public.model_connections (company_id, connection_id, connection_name, kind, address, key_name) values
  ('11111111-1111-4111-8111-111111111111', 'model-a', 'Model A', 'provider_style', 'https://model-a.example.test', 'MODEL_KEY_A'),
  ('22222222-2222-4222-8222-222222222222', 'model-b', 'Model B', 'provider_style', 'https://model-b.example.test', 'MODEL_KEY_B');

insert into public.turn_states (company_id, state_key, state) values
  ('11111111-1111-4111-8111-111111111111', 'chat-a', '{}'::jsonb),
  ('22222222-2222-4222-8222-222222222222', 'chat-b', '{}'::jsonb);

insert into public.approvals (id, company_id, approval_id, location_id, run_id, request, status) values
  ('1000000d-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'approval-a-1', 'location-a', 'run-a',
   '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-a"},"plan":"Plan for company A","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending'),
  ('1000000d-1111-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'approval-a-2', 'location-a', 'run-a',
   '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-a"},"plan":"Plan for company A, second","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending'),
  ('1000000d-2222-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'approval-b-1', 'location-b', 'run-b',
   '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-b"},"plan":"Plan for company B","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending'),
  ('1000000d-2222-4000-8000-000000000004', '22222222-2222-4222-8222-222222222222', 'approval-b-2', 'location-b', 'run-b',
   '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-b"},"plan":"Plan for company B, second","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending');

insert into wall_test.fixtures (table_name, pk_column, a_id, b_id) values
  ('companies', 'company_id', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'),
  ('memberships', 'id', '0e000001-1111-4000-8000-000000000001', '0e000001-2222-4000-8000-000000000002'),
  ('paired_boxes', 'id', '10000001-1111-4000-8000-000000000001', '10000001-2222-4000-8000-000000000002'),
  ('pairing_codes', 'id', '10000002-1111-4000-8000-000000000001', '10000002-2222-4000-8000-000000000002'),
  ('used_passes', 'id', '10000003-1111-4000-8000-000000000001', '10000003-2222-4000-8000-000000000002'),
  ('chats', 'id', '10000004-1111-4000-8000-000000000001', '10000004-2222-4000-8000-000000000002'),
  ('turns', 'id', '10000005-1111-4000-8000-000000000001', '10000005-2222-4000-8000-000000000002'),
  ('chat_campaign_links', 'id', '10000006-1111-4000-8000-000000000001', '10000006-2222-4000-8000-000000000002'),
  ('dashboards', 'id', '10000007-1111-4000-8000-000000000001', '10000007-2222-4000-8000-000000000002'),
  ('notes', 'id', '10000008-1111-4000-8000-000000000001', '10000008-2222-4000-8000-000000000002'),
  ('screen_prefs', 'id', '10000009-1111-4000-8000-000000000001', '10000009-2222-4000-8000-000000000002'),
  ('answer_marks', 'id', '1000000a-1111-4000-8000-000000000001', '1000000a-2222-4000-8000-000000000002'),
  ('knowledge_files', 'id', '1000000b-1111-4000-8000-000000000001', '1000000b-2222-4000-8000-000000000002'),
  ('queued_messages', 'id', '1000000c-1111-4000-8000-000000000001', '1000000c-2222-4000-8000-000000000002'),
  ('approvals', 'id', '1000000d-1111-4000-8000-000000000001', '1000000d-2222-4000-8000-000000000002'),
  ('jobs', 'id', '1000000f-1111-4000-8000-000000000001', '1000000f-2222-4000-8000-000000000002'),
  ('job_heartbeats', 'id', '10000010-1111-4000-8000-000000000001', '10000010-2222-4000-8000-000000000002'),
  ('daily_usage', 'id', '10000011-1111-4000-8000-000000000001', '10000011-2222-4000-8000-000000000002'),
  ('support_windows', 'id', '10000012-1111-4000-8000-000000000001', '10000012-2222-4000-8000-000000000002'),
  ('access_log', 'id', '10000013-1111-4000-8000-000000000001', '10000013-2222-4000-8000-000000000002'),
  ('secret_reads', 'id', '10000014-1111-4000-8000-000000000001', '10000014-2222-4000-8000-000000000002'),
  ('files', 'id', '10000015-1111-4000-8000-000000000001', '10000015-2222-4000-8000-000000000002'),
  ('caf_connections', 'company_id', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'),
  ('model_connections', 'company_id', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'),
  ('turn_states', 'company_id', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');

-- Every table's cross-company insert attempt, with valid values for the target
-- company and fresh unique keys where needed.
create or replace function wall_test.cross_inserts(
  p_other uuid, p_owner uuid, p_box uuid, p_chat uuid, p_turn uuid, p_job uuid
) returns text[]
language sql immutable as $$
  select array[
    $q$insert into public.companies (company_id, company_name) values (gen_random_uuid(), 'Cross probe')$q$,
    format($q$insert into public.memberships (company_id, user_id, role) values (%L::uuid, gen_random_uuid(), 'member')$q$, p_other),
    format($q$insert into public.paired_boxes (company_id, public_key, box_address) values (%L::uuid, 'cross-probe-public-key-000001', 'https://cross.example.test')$q$, p_other),
    format($q$insert into public.pairing_codes (company_id, code_hash, created_by, expires_at) values (%L::uuid, 'cross-probe-code-hash-000001', %L::uuid, now() + interval '5 minutes')$q$, p_other, p_owner),
    format($q$insert into public.used_passes (company_id, pass_id, box_id, owner_id, issued_at, expires_at) values (%L::uuid, 'cross-probe-pass-000001', %L::uuid, %L::uuid, now(), now() + interval '1 minute')$q$, p_other, p_box, p_owner),
    format($q$insert into public.chats (id, company_id, title) values (gen_random_uuid(), %L::uuid, 'Cross probe'::text)$q$, p_other),
    format($q$insert into public.turns (id, company_id, chat_id, seq, role, text, origin_tag) values (gen_random_uuid(), %L::uuid, %L::uuid, 99, 'owner', 'Cross probe', 'studio:cross-probe')$q$, p_other, p_chat),
    format($q$insert into public.chat_campaign_links (id, company_id, chat_id, run_id) values (gen_random_uuid(), %L::uuid, %L::uuid, 'run-cross-probe-000001')$q$, p_other, p_chat),
    format($q$insert into public.dashboards (id, company_id, dashboard_name) values (gen_random_uuid(), %L::uuid, 'Cross probe')$q$, p_other),
    format($q$insert into public.notes (id, company_id, scope, text, author_id) values (gen_random_uuid(), %L::uuid, 'company', 'Cross probe', %L::uuid)$q$, p_other, p_owner),
    format($q$insert into public.screen_prefs (id, company_id, user_id) values (gen_random_uuid(), %L::uuid, gen_random_uuid())$q$, p_other),
    format($q$insert into public.answer_marks (id, company_id, turn_id, user_id, mark) values (gen_random_uuid(), %L::uuid, %L::uuid, gen_random_uuid(), 'up')$q$, p_other, p_turn),
    format($q$insert into public.knowledge_files (id, company_id, kind, file_name) values (gen_random_uuid(), %L::uuid, 'offer', 'cross-probe.pdf')$q$, p_other),
    format($q$insert into public.queued_messages (id, company_id, chat_id, text, request_key) values (gen_random_uuid(), %L::uuid, %L::uuid, 'Cross probe', 'cross-probe-queue-000001')$q$, p_other, p_chat),
    format($q$insert into public.approvals (id, company_id, approval_id, location_id, run_id, request) values (gen_random_uuid(), %L::uuid, 'cross-probe-approval-000001', 'location-a', 'run-a', '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-a"},"plan":"Cross probe","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb)$q$, p_other),
    format($q$insert into public.jobs (id, company_id, kind, request_key) values (gen_random_uuid(), %L::uuid, 'light', 'cross-probe-job-000001')$q$, p_other),
    format($q$insert into public.job_heartbeats (id, company_id, job_id, beat_at, lease_expires_at) values (gen_random_uuid(), %L::uuid, %L::uuid, now(), now() + interval '1 minute')$q$, p_other, p_job),
    format($q$insert into public.daily_usage (id, company_id, day) values (gen_random_uuid(), %L::uuid, date '2026-12-21')$q$, p_other),
    format($q$insert into public.support_windows (id, company_id, support_account, reason, started_at, expires_at) values (gen_random_uuid(), %L::uuid, 'fixture_support', 'Cross probe', now(), now() + interval '60 minutes')$q$, p_other),
    format($q$insert into public.access_log (id, company_id, actor_kind, actor_id, action) values (gen_random_uuid(), %L::uuid, 'admin', 'fixture_admin', 'company_created')$q$, p_other),
    format($q$insert into public.secret_reads (id, company_id, reader, secret_name) values (gen_random_uuid(), %L::uuid, 'engine', 'fixture_secret')$q$, p_other),
    format($q$insert into public.files (id, company_id, storage_path, file_name, mime_type, bytes, kind) values (gen_random_uuid(), %L::uuid, %L::text || '/cross-probe.pdf', 'cross-probe.pdf', 'application/pdf', 1, 'upload')$q$, p_other, p_other),
    format($q$insert into public.caf_connections (company_id) values (%L::uuid)$q$, p_other),
    format($q$insert into public.model_connections (company_id, connection_id, connection_name, kind, address, key_name) values (%L::uuid, 'cross-probe', 'Cross probe', 'provider_style', 'https://cross.example.test', 'CROSS_PROBE')$q$, p_other),
    format($q$insert into public.turn_states (company_id, state_key, state) values (%L::uuid, 'cross-probe', '{}'::jsonb)$q$, p_other)
  ];
$$;

create or replace function wall_test.table_labels() returns text[]
language sql immutable as $$
  select array[
    'companies', 'memberships', 'paired_boxes', 'pairing_codes', 'used_passes', 'chats', 'turns',
    'chat_campaign_links', 'dashboards', 'notes', 'screen_prefs', 'answer_marks', 'knowledge_files',
    'queued_messages', 'approvals', 'jobs', 'job_heartbeats', 'daily_usage',
    'support_windows', 'access_log', 'secret_reads', 'files',
    'caf_connections', 'model_connections', 'turn_states'
  ];
$$;

-- ---------------------------------------------------------------------------
-- Signed-in session checks (F94-A1): every table, reads, inserts, updates and
-- deletes nothing of the other company, and refuses to give a row away.
-- ---------------------------------------------------------------------------

create or replace function wall_test.check_sessions(p_me uuid, p_other uuid, p_label text) returns void
language plpgsql as $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_b constant uuid := '22222222-2222-4222-8222-222222222222';
  v_owner_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_owner_b constant uuid := 'b0000000-0000-4000-8000-000000000001';
  v_box_a constant uuid := '10000001-1111-4000-8000-000000000001';
  v_box_b constant uuid := '10000001-2222-4000-8000-000000000002';
  v_chat_a constant uuid := '10000004-1111-4000-8000-000000000001';
  v_chat_b constant uuid := '10000004-2222-4000-8000-000000000002';
  v_turn_a constant uuid := '10000005-1111-4000-8000-000000000001';
  v_turn_b constant uuid := '10000005-2222-4000-8000-000000000002';
  v_job_a constant uuid := '1000000f-1111-4000-8000-000000000001';
  v_job_b constant uuid := '1000000f-2222-4000-8000-000000000002';
  f record;
  v_count bigint;
  v_rows integer;
  v_own_pk uuid;
  v_other_pk uuid;
  v_other_owner uuid;
  v_other_box uuid;
  v_other_chat uuid;
  v_other_turn uuid;
  v_other_job uuid;
  v_inserts text[];
  v_labels text[];
  i integer;
begin
  v_other_owner := case when p_other = v_a then v_owner_a else v_owner_b end;
  v_other_box := case when p_other = v_a then v_box_a else v_box_b end;
  v_other_chat := case when p_other = v_a then v_chat_a else v_chat_b end;
  v_other_turn := case when p_other = v_a then v_turn_a else v_turn_b end;
  v_other_job := case when p_other = v_a then v_job_a else v_job_b end;

  for f in select * from wall_test.fixtures order by table_name loop
    v_own_pk := case when p_me = v_a then f.a_id else f.b_id end;
    v_other_pk := case when p_other = v_a then f.a_id else f.b_id end;

    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_me) into v_count;
    perform wall_test.require(v_count >= 1, format('F94-A1 %s session reads its own rows in %s', p_label, f.table_name));
    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_other) into v_count;
    perform wall_test.require(v_count = 0, format('F94-A1 %s session reads %s row(s) of the other company in %s', p_label, v_count, f.table_name));

    if has_table_privilege(format('public.%I', f.table_name), 'UPDATE') then
      execute format('update public.%I set company_id = company_id where %I = %L::uuid', f.table_name, f.pk_column, v_own_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 1, format('F94-A1 %s session updates its own row in %s (rows=%s)', p_label, f.table_name, v_rows));
    else
      perform wall_test.expect_refused(
        format('update public.%I set company_id = company_id where %I = %L::uuid', f.table_name, f.pk_column, v_own_pk),
        format('F94-A1 %s session updates its own row in %s', p_label, f.table_name)
      );
    end if;
    begin
      execute format('update public.%I set company_id = company_id where %I = %L::uuid', f.table_name, f.pk_column, v_other_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 0, format('F94-A1 %s session updates %s row(s) of the other company in %s', p_label, v_rows, f.table_name));
    exception when insufficient_privilege then
      null;
    end;

    begin
      execute format('delete from public.%I where %I = %L::uuid', f.table_name, f.pk_column, v_other_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 0, format('F94-A1 %s session deletes %s row(s) of the other company in %s', p_label, v_rows, f.table_name));
    exception when insufficient_privilege then
      null;
    end;

    perform wall_test.expect_move_refused(
      format('update public.%I set company_id = %L::uuid where %I = %L::uuid', f.table_name, p_other, f.pk_column, v_own_pk),
      format('F94-A1 %s session moves its own row to the other company in %s', p_label, f.table_name)
    );
  end loop;

  v_inserts := wall_test.cross_inserts(p_other, v_other_owner, v_other_box, v_other_chat, v_other_turn, v_other_job);
  v_labels := wall_test.table_labels();
  for i in 1..array_length(v_inserts, 1) loop
    perform wall_test.expect_refused(v_inserts[i], format('F94-A1 %s session inserts a %s row for the other company', p_label, v_labels[i]));
  end loop;

  select count(*) from public.approval_queue where company_id = p_me into v_count;
  perform wall_test.require(v_count >= 1, format('F94-A1 %s session reads its own approval_queue rows', p_label));
  select count(*) from public.approval_queue where company_id = p_other into v_count;
  perform wall_test.require(v_count = 0, format('F94-A1 %s session reads %s approval_queue row(s) of the other company', p_label, v_count));
  select count(*) from public.chat_overview where company_id = p_me into v_count;
  perform wall_test.require(v_count >= 1, format('F94-A1 %s session reads its own chat_overview rows', p_label));
  select count(*) from public.chat_overview where company_id = p_other into v_count;
  perform wall_test.require(v_count = 0, format('F94-A1 %s session reads %s chat_overview row(s) of the other company', p_label, v_count));

  perform wall_test.ok(format('F94-A1 %s session: 25 tables and 2 views read, inserted, updated and deleted nothing of the other company', p_label));
end;
$$;

-- ---------------------------------------------------------------------------
-- The worker check (F94-A2): plain user, one company per transaction, same
-- row rules, and no company set reads nothing.
-- ---------------------------------------------------------------------------

create or replace function wall_test.check_worker(p_me uuid, p_other uuid, p_label text) returns void
language plpgsql as $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_b constant uuid := '22222222-2222-4222-8222-222222222222';
  v_owner_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_owner_b constant uuid := 'b0000000-0000-4000-8000-000000000001';
  v_box_a constant uuid := '10000001-1111-4000-8000-000000000001';
  v_box_b constant uuid := '10000001-2222-4000-8000-000000000002';
  v_chat_a constant uuid := '10000004-1111-4000-8000-000000000001';
  v_chat_b constant uuid := '10000004-2222-4000-8000-000000000002';
  v_turn_a constant uuid := '10000005-1111-4000-8000-000000000001';
  v_turn_b constant uuid := '10000005-2222-4000-8000-000000000002';
  f record;
  v_count bigint;
  v_rows integer;
  v_own_pk uuid;
  v_other_pk uuid;
  v_me_owner uuid;
  v_other_owner uuid;
  v_other_box uuid;
  v_other_chat uuid;
  v_other_turn uuid;
  v_other_job uuid;
  v_note_id uuid;
  v_inserts text[];
  v_labels text[];
  i integer;
begin
  v_me_owner := case when p_me = v_a then v_owner_a else v_owner_b end;
  v_other_owner := case when p_other = v_a then v_owner_a else v_owner_b end;
  v_other_box := case when p_other = v_a then v_box_a else v_box_b end;
  v_other_chat := case when p_other = v_a then v_chat_a else v_chat_b end;
  v_other_turn := case when p_other = v_a then v_turn_a else v_turn_b end;
  v_other_job := case when p_other = v_a then '1000000f-1111-4000-8000-000000000001'::uuid else '1000000f-2222-4000-8000-000000000002'::uuid end;

  for f in select * from wall_test.fixtures order by table_name loop
    v_own_pk := case when p_me = v_a then f.a_id else f.b_id end;
    v_other_pk := case when p_other = v_a then f.a_id else f.b_id end;

    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_me) into v_count;
    perform wall_test.require(v_count >= 1, format('F94-A2 worker (%s) reads its own rows in %s', p_label, f.table_name));
    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_other) into v_count;
    perform wall_test.require(v_count = 0, format('F94-A2 worker (%s) reads %s row(s) of the other company in %s', p_label, v_count, f.table_name));

    if has_table_privilege(format('public.%I', f.table_name), 'UPDATE') then
      execute format('update public.%I set company_id = company_id where %I = %L::uuid', f.table_name, f.pk_column, v_own_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 1, format('F94-A2 worker (%s) updates its own row in %s (rows=%s)', p_label, f.table_name, v_rows));
    end if;

    begin
      execute format('update public.%I set company_id = company_id where %I = %L::uuid', f.table_name, f.pk_column, v_other_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 0, format('F94-A2 worker (%s) updates %s row(s) of the other company in %s', p_label, v_rows, f.table_name));
    exception when insufficient_privilege then
      null;
    end;

    begin
      execute format('delete from public.%I where %I = %L::uuid', f.table_name, f.pk_column, v_other_pk);
      get diagnostics v_rows = row_count;
      perform wall_test.require(v_rows = 0, format('F94-A2 worker (%s) deletes %s row(s) of the other company in %s', p_label, v_rows, f.table_name));
    exception when insufficient_privilege then
      null;
    end;

    perform wall_test.expect_move_refused(
      format('update public.%I set company_id = %L::uuid where %I = %L::uuid', f.table_name, p_other, f.pk_column, v_own_pk),
      format('F94-A2 worker (%s) moves its own row to the other company in %s', p_label, f.table_name)
    );
  end loop;

  -- The worker writes its own company's records.
  insert into public.notes (id, company_id, scope, text, author_id)
  values (gen_random_uuid(), p_me, 'company', 'Worker note', v_me_owner)
  returning id into v_note_id;
  update public.notes set text = 'Worker note edited' where id = v_note_id;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 1, format('F94-A2 worker (%s) updates its own note', p_label));
  delete from public.notes where id = v_note_id;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 1, format('F94-A2 worker (%s) deletes its own note', p_label));

  v_inserts := wall_test.cross_inserts(p_other, v_other_owner, v_other_box, v_other_chat, v_other_turn, v_other_job);
  v_labels := wall_test.table_labels();
  for i in 1..array_length(v_inserts, 1) loop
    perform wall_test.expect_refused(v_inserts[i], format('F94-A2 worker (%s) inserts a %s row for the other company', p_label, v_labels[i]));
  end loop;

  select count(*) from public.approval_queue where company_id = p_me into v_count;
  perform wall_test.require(v_count >= 1, format('F94-A2 worker (%s) reads its own approval_queue rows', p_label));
  select count(*) from public.approval_queue where company_id = p_other into v_count;
  perform wall_test.require(v_count = 0, format('F94-A2 worker (%s) reads %s approval_queue row(s) of the other company', p_label, v_count));
  select count(*) from public.chat_overview where company_id = p_me into v_count;
  perform wall_test.require(v_count >= 1, format('F94-A2 worker (%s) reads its own chat_overview rows', p_label));
  select count(*) from public.chat_overview where company_id = p_other into v_count;
  perform wall_test.require(v_count = 0, format('F94-A2 worker (%s) reads %s chat_overview row(s) of the other company', p_label, v_count));

  perform wall_test.ok(format('F94-A2 worker (%s): 25 tables and 2 views, own rows written, other company refused', p_label));
end;
$$;

create or replace function wall_test.check_worker_no_company() returns void
language plpgsql as $$
declare
  f record;
  v_count bigint;
  v_rows integer;
begin
  for f in select * from wall_test.fixtures order by table_name loop
    execute format('select count(*) from public.%I', f.table_name) into v_count;
    perform wall_test.require(v_count = 0, format('F94-A2 worker with no company reads %s row(s) from %s', v_count, f.table_name));
  end loop;
  select count(*) from public.approval_queue into v_count;
  perform wall_test.require(v_count = 0, 'F94-A2 worker with no company reads no approval_queue rows');
  select count(*) from public.chat_overview into v_count;
  perform wall_test.require(v_count = 0, 'F94-A2 worker with no company reads no chat_overview rows');

  perform wall_test.expect_refused(
    $q$insert into public.notes (company_id, scope, text, author_id) values ('11111111-1111-4111-8111-111111111111'::uuid, 'company', 'No company', 'a0000000-0000-4000-8000-000000000001'::uuid)$q$,
    'F94-A2 worker with no company inserts no note'
  );
  perform wall_test.expect_refused(
    $q$insert into public.approvals (company_id, approval_id, location_id, run_id, request) values ('11111111-1111-4111-8111-111111111111'::uuid, 'no-company-approval', 'location-a', 'run-a', '{"kind":"plan_build"}'::jsonb)$q$,
    'F94-A2 worker with no company inserts no approval'
  );
  update public.notes set text = 'Should not change' where id = '10000008-1111-4000-8000-000000000001'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A2 worker with no company updates %s note(s)', v_rows));
  delete from public.notes where id = '10000008-1111-4000-8000-000000000001'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A2 worker with no company deletes %s note(s)', v_rows));

  perform wall_test.ok('F94-A2 worker with no company reads and writes nothing');
end;
$$;

-- ---------------------------------------------------------------------------
-- A person in two companies sees one at a time, the one chosen in the session
-- (F94-A4).
-- ---------------------------------------------------------------------------

create or replace function wall_test.check_single_company(p_company uuid, p_other uuid) returns void
language plpgsql as $$
declare
  f record;
  v_count bigint;
begin
  for f in select * from wall_test.fixtures order by table_name loop
    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_company) into v_count;
    perform wall_test.require(v_count >= 1, format('F94-A4 chosen company session reads its rows in %s', f.table_name));
    execute format('select count(*) from public.%I where company_id = %L::uuid', f.table_name, p_other) into v_count;
    perform wall_test.require(v_count = 0, format('F94-A4 chosen company session reads %s row(s) of the other company in %s', v_count, f.table_name));
  end loop;
  perform wall_test.ok('F94-A4 session sees only its chosen company in 25 tables');
end;
$$;

create or replace function wall_test.check_no_rows() returns void
language plpgsql as $$
declare
  f record;
  v_count bigint;
begin
  for f in select * from wall_test.fixtures order by table_name loop
    execute format('select count(*) from public.%I', f.table_name) into v_count;
    perform wall_test.require(v_count = 0, format('session with no company reads %s row(s) from %s', v_count, f.table_name));
  end loop;
  perform wall_test.ok('session with no company claim reads nothing');
end;
$$;

-- ---------------------------------------------------------------------------
-- Runs the checks
-- ---------------------------------------------------------------------------

-- 1. The real schema passes the audit before any probe.
select wall_test.audit();
do $$ begin perform wall_test.ok('F94-A3 schema audit: every table has company_id and row rules, every view uses security_invoker'); end $$;
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' order by tablename loop
    perform wall_test.require(
      exists (select 1 from wall_test.fixtures where table_name = t.tablename),
      format('table %s has no wall fixture', t.tablename)
    );
  end loop;
  perform wall_test.ok('F94-A1 every public table has a line in wall_test.fixtures');
end
$$;

-- 1b. LIVETEST: a real Supabase project hands anon and authenticated rights no
-- migration names. 0021 takes them back.
savepoint supabase_defaults;
do $$ begin if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if; end $$;
grant all on all tables in schema public to anon;
grant truncate, references, trigger on all tables in schema public to authenticated;
grant delete on public.approvals to authenticated;
\ir ../migrations/0021_only_named_grants.sql
select wall_test.audit();
do $$
declare t record;
begin
  for t in select oid, relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'v') loop
    perform wall_test.require(not has_table_privilege('anon'::name, t.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'), format('anon has no right on %s', t.relname));
    perform wall_test.require(not has_table_privilege('authenticated'::name, t.oid, 'TRUNCATE, REFERENCES, TRIGGER'), format('authenticated cannot truncate %s', t.relname));
  end loop;
  perform wall_test.require(has_table_privilege('authenticated'::name, 'public.chats', 'SELECT, INSERT'), 'authenticated keeps the rights its row rules name');
  perform wall_test.ok('rights Supabase adds by itself are taken back');
end
$$;
rollback to savepoint supabase_defaults;

-- 2. F94-A1: each company's signed-in session tries every table and view.
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
select wall_test.check_sessions('11111111-1111-4111-8111-111111111111'::uuid, '22222222-2222-4222-8222-222222222222'::uuid, 'company A');
do $$
begin
  perform wall_test.expect_refused(
    $q$update public.companies set app_on = true where company_id = '11111111-1111-4111-8111-111111111111'::uuid$q$,
    'F94 owner switches its own company app on in public.companies'
  );
  perform wall_test.expect_refused(
    $q$insert into public.paired_boxes (company_id, public_key, box_address) values ('11111111-1111-4111-8111-111111111111'::uuid, 'owner-probe-public-key-000001', 'https://owner-probe.example.test')$q$,
    'F94 owner pairs its own box in public.paired_boxes'
  );
  perform wall_test.expect_refused(
    $q$delete from public.used_passes where company_id = '11111111-1111-4111-8111-111111111111'::uuid$q$,
    'F94 owner deletes used passes from public.used_passes'
  );
  perform wall_test.ok('F94 owner session cannot switch the app on, pair a box or delete a used pass');
end
$$;
reset role;

select set_config('request.jwt.claims', wall_test.claims_json('22222222-2222-4222-8222-222222222222'::uuid, 'owner', 'b0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
select wall_test.check_sessions('22222222-2222-4222-8222-222222222222'::uuid, '11111111-1111-4111-8111-111111111111'::uuid, 'company B');
reset role;

-- 3. F94-A2: the worker's role and its two companies.
do $$
declare v_role record;
begin
  perform wall_test.require((select count(*) from pg_roles where rolname = 'worker') = 1, 'F94-A2 worker role exists');
  select rolsuper, rolbypassrls, rolcanlogin, rolcreatedb, rolcreaterole
    into v_role
    from pg_roles where rolname = 'worker';
  perform wall_test.require(v_role.rolsuper = false, 'F94-A2 worker is not a superuser');
  perform wall_test.require(v_role.rolbypassrls = false, 'F94-A2 worker cannot bypass row rules');
  perform wall_test.require(v_role.rolcanlogin = true, 'F94-A2 worker is a plain login user');
  perform wall_test.require(v_role.rolcreatedb = false and v_role.rolcreaterole = false, 'F94-A2 worker creates no database or role');
  perform wall_test.require((select count(*) from pg_tables where schemaname = 'public' and tableowner = 'worker') = 0, 'F94-A2 worker owns no table');
  perform wall_test.require(
    (select count(*) from pg_auth_members m join pg_roles r on r.oid = m.roleid where m.member = 'worker'::regrole and (r.rolsuper or r.rolbypassrls)) = 0,
    'F94-A2 worker belongs to no privileged role'
  );
  perform wall_test.ok('F94-A2 worker is a plain database user: no superuser, no bypassrls, owns nothing');
end
$$;

savepoint worker_company_a;
set local role worker;
select public.worker_set_company('11111111-1111-4111-8111-111111111111'::uuid);
select wall_test.check_worker('11111111-1111-4111-8111-111111111111'::uuid, '22222222-2222-4222-8222-222222222222'::uuid, 'company A');
do $$
declare v_rows bigint;
begin
  -- A worker cannot turn row rules off.
  set local row_security = off;
  begin
    select count(*) into v_rows from public.notes;
    raise exception 'WALL FAIL: F94-A2 worker read notes with row_security off';
  exception when insufficient_privilege then
    null;
  end;
  reset row_security;
  -- SET ROLE is checked against the session user, and this file runs as a
  -- superuser, so it cannot be probed with SET ROLE here.
  perform wall_test.require(
    (select count(*) from pg_auth_members where member = 'worker'::regrole) = 0,
    'F94-A2 worker is a member of no role, so it can become no other role'
  );
  perform wall_test.require(
    not pg_has_role('worker', 'authenticated', 'MEMBER'),
    'F94-A2 worker cannot become authenticated'
  );
  begin
    execute 'set local session_replication_role = replica';
    raise exception 'WALL FAIL: F94-A2 worker set session_replication_role';
  exception when insufficient_privilege then
    null;
  end;
  perform wall_test.ok('F94-A2 worker cannot skip row rules: row_security off and replica mode refused; worker can become no other role');
end
$$;
reset role;
rollback to savepoint worker_company_a;

savepoint worker_company_b;
set local role worker;
select public.worker_set_company('22222222-2222-4222-8222-222222222222'::uuid);
select wall_test.check_worker('22222222-2222-4222-8222-222222222222'::uuid, '11111111-1111-4111-8111-111111111111'::uuid, 'company B');
reset role;
rollback to savepoint worker_company_b;

savepoint worker_no_company;
set local role worker;
select public.worker_set_company(null);
select wall_test.check_worker_no_company();
reset role;
rollback to savepoint worker_no_company;

-- 3c. F109: the oversight tables are append only: the worker reads its own
-- company's rows and cannot write them; even the table owner cannot change or
-- delete a logged row.
savepoint oversight_worker;
set local role worker;
select public.worker_set_company('11111111-1111-4111-8111-111111111111'::uuid);
do $$
declare v_count bigint;
begin
  select count(*) into v_count from public.support_windows where company_id = '11111111-1111-4111-8111-111111111111'::uuid;
  perform wall_test.require(v_count = 1, format('F109 worker reads its own support_windows rows (rows=%s)', v_count));
  select count(*) into v_count from public.access_log where company_id = '22222222-2222-4222-8222-222222222222'::uuid;
  perform wall_test.require(v_count = 0, format('F109 worker reads %s access_log row(s) of the other company', v_count));
  perform wall_test.require(not has_table_privilege('public.support_windows', 'INSERT'), 'F109 worker cannot insert support_windows');
  perform wall_test.require(not has_table_privilege('public.access_log', 'UPDATE'), 'F109 worker cannot update access_log');
  perform wall_test.require(not has_table_privilege('public.secret_reads', 'DELETE'), 'F109 worker cannot delete secret_reads');
  perform wall_test.expect_refused(
    $q$insert into public.access_log (company_id, actor_kind, actor_id, action) values ('11111111-1111-4111-8111-111111111111'::uuid, 'admin', 'worker_should_not', 'company_created')$q$,
    'F109 worker inserts an access_log row'
  );
  perform wall_test.ok('F109 worker reads its own oversight rows and cannot write them');
end
$$;
reset role;
rollback to savepoint oversight_worker;

savepoint oversight_append_only;
do $$
declare v_msg text := '';
begin
  begin
    update public.access_log set actor_id = 'changed' where id = '10000013-1111-4000-8000-000000000001'::uuid;
  exception when others then
    v_msg := sqlerrm;
  end;
  perform wall_test.require(v_msg = 'the access log cannot be changed or deleted', format('F109 access_log update raised: %s', coalesce(nullif(v_msg, ''), 'no error')));
  v_msg := '';
  begin
    delete from public.support_windows where id = '10000012-1111-4000-8000-000000000001'::uuid;
  exception when others then
    v_msg := sqlerrm;
  end;
  perform wall_test.require(v_msg = 'the access log cannot be changed or deleted', format('F109 support_windows delete raised: %s', coalesce(nullif(v_msg, ''), 'no error')));
  perform wall_test.ok('F109 the append-only trigger refuses updates and deletes for every role');
end
$$;
rollback to savepoint oversight_append_only;

-- 3d. DBREAL: a running job with a live lease is handed its Convert & Flow
--     value and one secret_reads row says so; without a lease it gets neither.
savepoint hand_over;
grant usage on schema wall_test to service_role;
create schema if not exists vault;
do $vault_setup$
begin
  -- The throwaway database has no Supabase Vault; stand in for what is read.
  if to_regclass('vault.decrypted_secrets') is null then
    execute 'create table vault.secrets (name text unique, secret text)';
    execute 'create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets';
    execute $q$insert into vault.secrets values ('caf:11111111-1111-4111-8111-111111111111:caf_location_id', 'fixture-location')$q$;
  else
    execute $q$select vault.create_secret('fixture-location', 'caf:11111111-1111-4111-8111-111111111111:caf_location_id', '')$q$;
  end if;
end
$vault_setup$;
insert into public.jobs (id, company_id, kind, state, attempts, lease_expires_at, request_key) values
  ('10000019-1111-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'heavy', 'running', 1, now() + interval '5 minutes', 'dbreal-live'),
  ('10000019-1111-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'light', 'running', 1, now() - interval '5 minutes', 'dbreal-late');
set local role service_role;
do $$
declare
  v_value text;
  v_late boolean := false;
begin
  v_value := public.caf_hand_over_secret('11111111-1111-4111-8111-111111111111', 'caf_location_id', '10000019-1111-4000-8000-000000000001', 'job_runner');
  perform wall_test.require(v_value = 'fixture-location', 'DBREAL a running job gets the value');
  begin
    perform public.caf_hand_over_secret('11111111-1111-4111-8111-111111111111', 'caf_location_id', '10000019-1111-4000-8000-000000000002', 'job_runner');
  exception when raise_exception then
    v_late := true;
  end;
  perform wall_test.require(v_late, 'DBREAL a job whose lease ran out gets nothing');
end
$$;
reset role;
do $$
begin
  perform wall_test.require(
    (select count(*) from public.secret_reads where job_id in ('10000019-1111-4000-8000-000000000001', '10000019-1111-4000-8000-000000000002')
      and secret_name = 'caf_location_id' and reader = 'job_runner') = 1,
    'DBREAL one secret_reads row for the hand-over');
  perform wall_test.ok('DBREAL a running job is handed its value and the read is logged');
end
$$;
rollback to savepoint hand_over;

-- 4. F94-A3: probes fail the audit and name themselves; safe views pass.
select wall_test.expect_audit_names(
  array['create table public.wall_probe_no_rls (id uuid primary key, company_id uuid)'],
  'drop table public.wall_probe_no_rls',
  'wall_probe_no_rls',
  'table with row level security off'
);
select wall_test.expect_audit_names(
  array[
    'create table public.wall_probe_no_company (id uuid primary key)',
    'alter table public.wall_probe_no_company enable row level security',
    'grant select on public.wall_probe_no_company to authenticated',
    'create policy probe_nc on public.wall_probe_no_company for select to authenticated using (true)'
  ],
  'drop table public.wall_probe_no_company',
  'wall_probe_no_company',
  'table with no company_id'
);
select wall_test.expect_audit_names(
  array[
    'create table public.wall_probe_loose (id uuid primary key default gen_random_uuid(), company_id uuid not null)',
    'alter table public.wall_probe_loose enable row level security',
    'grant select, insert, update, delete on public.wall_probe_loose to authenticated',
    'create policy probe_loose on public.wall_probe_loose for all to authenticated using (true) with check (true)'
  ],
  'drop table public.wall_probe_loose',
  'wall_probe_loose',
  'table whose row rule compares nothing'
);
select wall_test.expect_audit_names(
  array[
    'create table public.wall_probe_bad_check (id uuid primary key default gen_random_uuid(), company_id uuid not null)',
    'alter table public.wall_probe_bad_check enable row level security',
    'grant select, insert, update, delete on public.wall_probe_bad_check to authenticated',
    'create policy probe_bad_check on public.wall_probe_bad_check for all to authenticated using (company_id = public.app_company_id()) with check (true)'
  ],
  'drop table public.wall_probe_bad_check',
  'wall_probe_bad_check',
  'table whose insert or update rule lets a row change company'
);
select wall_test.expect_audit_names(
  array[
    'create table public.wall_probe_no_write_rule (id uuid primary key default gen_random_uuid(), company_id uuid not null)',
    'alter table public.wall_probe_no_write_rule enable row level security',
    'grant select, insert, update, delete on public.wall_probe_no_write_rule to authenticated',
    'create policy probe_no_write_rule on public.wall_probe_no_write_rule for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())'
  ],
  'drop table public.wall_probe_no_write_rule',
  'wall_probe_no_write_rule',
  'table with the company rule but no owner-or-member write rule'
);
select wall_test.expect_audit_names(
  array[
    'create table public.wall_probe_no_worker_rule (id uuid primary key default gen_random_uuid(), company_id uuid not null)',
    'alter table public.wall_probe_no_worker_rule enable row level security',
    'grant select, insert, update, delete on public.wall_probe_no_worker_rule to authenticated',
    'create policy probe_no_worker_rule on public.wall_probe_no_worker_rule for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())',
    'create policy probe_no_worker_rule_insert on public.wall_probe_no_worker_rule as restrictive for insert to authenticated with check (public.app_role() in (''owner'', ''member''))',
    'create policy probe_no_worker_rule_update on public.wall_probe_no_worker_rule as restrictive for update to authenticated using (public.app_role() in (''owner'', ''member'')) with check (public.app_role() in (''owner'', ''member''))',
    'create policy probe_no_worker_rule_delete on public.wall_probe_no_worker_rule as restrictive for delete to authenticated using (public.app_role() in (''owner'', ''member''))'
  ],
  'drop table public.wall_probe_no_worker_rule',
  'wall_probe_no_worker_rule',
  'table with the company rule and write rules but no worker rule'
);
select wall_test.expect_audit_names(
  array['create view public.wall_probe_unsafe_view as select company_id from public.chats'],
  'drop view public.wall_probe_unsafe_view',
  'wall_probe_unsafe_view',
  'view without security_invoker'
);
do $$
begin
  execute 'create view public.wall_probe_safe_view with (security_invoker = true) as select company_id from public.chats';
  perform wall_test.audit();
  execute 'drop view public.wall_probe_safe_view';
  perform wall_test.ok('F94-A3 a view with security_invoker passes the audit');
end
$$;

-- 5. F94-A4: the token hook fills company and role from memberships; a person
-- in two companies sees one company per session, the chosen one.
do $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_b constant uuid := '22222222-2222-4222-8222-222222222222';
  v_owner_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_two constant uuid := 'c0000000-0000-4000-8000-000000000001';
  v_support constant uuid := 'd0000000-0000-4000-8000-000000000001';
  v_out jsonb;
begin
  insert into wall_test.hook_cases (case_name, claims) values
    ('single', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_owner_a,
      'claims', jsonb_build_object('sub', v_owner_a::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('provider', 'email'))
    )) -> 'claims'),
    ('two_none', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_two,
      'claims', jsonb_build_object('sub', v_two::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('provider', 'email'))
    )) -> 'claims'),
    ('two_a', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_two,
      'claims', jsonb_build_object('sub', v_two::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('company_id', v_a::text))
    )) -> 'claims'),
    ('two_b_chosen', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_two,
      'claims', jsonb_build_object('sub', v_two::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('chosen_company_id', v_b::text))
    )) -> 'claims'),
    ('two_b_user', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_two,
      'claims', jsonb_build_object('sub', v_two::text, 'role', 'authenticated', 'user_metadata', jsonb_build_object('chosen_company_id', v_b::text))
    )) -> 'claims'),
    ('wrong_choice', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_owner_a,
      'claims', jsonb_build_object('sub', v_owner_a::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('company_id', v_b::text))
    )) -> 'claims'),
    ('bad_uuid', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_two,
      'claims', jsonb_build_object('sub', v_two::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object('chosen_company_id', 'not-a-uuid'))
    )) -> 'claims'),
    ('no_membership', public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_support,
      'claims', jsonb_build_object('sub', v_support::text, 'role', 'authenticated', 'app_metadata', jsonb_build_object())
    )) -> 'claims');

  select claims into v_out from wall_test.hook_cases where case_name = 'single';
  perform wall_test.require(v_out #>> '{app_metadata,company_id}' = v_a::text, 'F94-A4 hook: single membership company');
  perform wall_test.require(v_out #>> '{app_metadata,company_role}' = 'owner', 'F94-A4 hook: single membership role');
  perform wall_test.require(v_out ->> 'sub' = v_owner_a::text, 'F94-A4 hook: keeps the person id');
  perform wall_test.require(v_out ->> 'role' = 'authenticated', 'F94-A4 hook: keeps the database role claim');
  perform wall_test.require(v_out #>> '{app_metadata,provider}' = 'email', 'F94-A4 hook: keeps other app_metadata');

  select claims into v_out from wall_test.hook_cases where case_name = 'two_none';
  perform wall_test.require(not ((v_out -> 'app_metadata') ? 'company_id'), 'F94-A4 hook: two memberships and no choice gives no company');
  perform wall_test.require(not ((v_out -> 'app_metadata') ? 'company_role'), 'F94-A4 hook: two memberships and no choice gives no role');

  select claims into v_out from wall_test.hook_cases where case_name = 'two_a';
  perform wall_test.require(v_out #>> '{app_metadata,company_id}' = v_a::text, 'F94-A4 hook: chosen company A');
  perform wall_test.require(v_out #>> '{app_metadata,company_role}' = 'owner', 'F94-A4 hook: role in company A is owner');

  select claims into v_out from wall_test.hook_cases where case_name = 'two_b_chosen';
  perform wall_test.require(v_out #>> '{app_metadata,company_id}' = v_b::text, 'F94-A4 hook: chosen company B');
  perform wall_test.require(v_out #>> '{app_metadata,company_role}' = 'member', 'F94-A4 hook: role in company B is member');

  select claims into v_out from wall_test.hook_cases where case_name = 'two_b_user';
  perform wall_test.require(v_out #>> '{app_metadata,company_id}' = v_b::text, 'F94-A4 hook: user-chosen company B validated');
  perform wall_test.require(v_out #>> '{app_metadata,company_role}' = 'member', 'F94-A4 hook: user-chosen role from memberships');

  select claims into v_out from wall_test.hook_cases where case_name = 'wrong_choice';
  perform wall_test.require(not ((v_out -> 'app_metadata') ? 'company_id'), 'F94-A4 hook: a choice that is not a membership gives no company');
  perform wall_test.require(not ((v_out ->> 'company_id') is not null), 'F94-A4 hook: no top-level company_id either');

  select claims into v_out from wall_test.hook_cases where case_name = 'bad_uuid';
  perform wall_test.require(not ((v_out -> 'app_metadata') ? 'company_id'), 'F94-A4 hook: a malformed choice gives no company');

  select claims into v_out from wall_test.hook_cases where case_name = 'no_membership';
  perform wall_test.require(not ((v_out -> 'app_metadata') ? 'company_id'), 'F94-A4 hook: a person with no membership gets no company');
  perform wall_test.ok('F94-A4 hook puts company and role from memberships into each session; bad choices fail closed');
end
$$;

-- F109: an open support window gives a company only with the second sign-in step
-- (0017); a member's claims are the same with and without it.
savepoint support_step;
do $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_owner_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_support constant uuid := 'd0000000-0000-4000-8000-000000000001';
  v_step jsonb;
  v_out jsonb;
begin
  insert into public.support_windows (company_id, support_account, reason, started_at, expires_at)
  values (v_a, v_support::text, 'Second step', now(), now() + interval '60 minutes');

  foreach v_step in array array['{}', '{"aal": null}', '{"aal": "aal1"}']::jsonb[] loop
    v_out := public.custom_access_token_hook(jsonb_build_object(
      'user_id', v_support, 'claims', v_step || jsonb_build_object('app_metadata', jsonb_build_object('company_id', v_a, 'company_role', 'support'))
    )) -> 'claims';
    perform wall_test.require(v_out = v_step || '{"app_metadata": {}}', format('F109 support without the second step gets no company: %s', v_out));
  end loop;

  v_out := public.custom_access_token_hook(jsonb_build_object('user_id', v_support, 'claims', '{"aal": "aal2"}'::jsonb)) -> 'claims';
  perform wall_test.require(
    v_out = jsonb_build_object('aal', 'aal2', 'app_metadata', jsonb_build_object('company_id', v_a, 'company_role', 'support')),
    format('F109 support with the second step gets the company of its window: %s', v_out));

  foreach v_step in array array['{}', '{"aal": "aal1"}', '{"aal": "aal2"}']::jsonb[] loop
    v_out := public.custom_access_token_hook(jsonb_build_object('user_id', v_owner_a, 'claims', v_step)) -> 'claims';
    perform wall_test.require(
      v_out = v_step || jsonb_build_object('app_metadata', jsonb_build_object('company_id', v_a, 'company_role', 'owner')),
      format('F109 an owner''s claims do not depend on the second step: %s', v_out));
  end loop;
  perform wall_test.ok('F109 a support window gives a company only with the second sign-in step; an owner is unchanged');
end
$$;
rollback to savepoint support_step;

-- F111: the keeper's beat is written and read by the server role alone, and never goes back.
savepoint keeper_beat;
do $$
declare
  v_role name;
  v_function text;
begin
  foreach v_role in array array['authenticated', 'worker']::name[] loop
    foreach v_function in array array['public.app_record_keeper_beat(timestamptz)', 'public.app_last_keeper_beat()'] loop
      perform wall_test.require(not has_function_privilege(v_role, v_function, 'EXECUTE'), format('F111 %s not executable by %s', v_function, v_role));
    end loop;
  end loop;
end
$$;
set local role service_role;
select public.app_record_keeper_beat('2026-12-23T05:01:00Z');
select public.app_record_keeper_beat('2026-12-23T05:00:00Z');
reset role;
do $$
begin
  perform wall_test.require(public.app_last_keeper_beat() = '2026-12-23T05:01:00Z'::timestamptz, 'F111 the last beat is kept');
  perform wall_test.ok('F111 the keeper''s beat belongs to the server role');
end
$$;
rollback to savepoint keeper_beat;

grant usage on schema wall_test to supabase_auth_admin;
do $$
begin
  perform wall_test.require(has_function_privilege('supabase_auth_admin'::name, 'public.custom_access_token_hook(jsonb)', 'EXECUTE'), 'F94-A4 hook executable by supabase_auth_admin');
  perform wall_test.require(not has_function_privilege('authenticated'::name, 'public.custom_access_token_hook(jsonb)', 'EXECUTE'), 'F94-A4 hook not executable by authenticated');
  perform wall_test.require(not has_function_privilege('worker'::name, 'public.custom_access_token_hook(jsonb)', 'EXECUTE'), 'F94-A4 hook not executable by worker');
  perform wall_test.ok('F94-A4 hook runs only for the auth service role');
end
$$;

savepoint hook_admin;
set local role supabase_auth_admin;
do $$
declare v_out jsonb;
begin
  v_out := public.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-000000000001',
    'claims', jsonb_build_object('sub', 'a0000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'app_metadata', jsonb_build_object())
  ));
  perform wall_test.require(v_out #>> '{claims,app_metadata,company_id}' = '11111111-1111-4111-8111-111111111111', 'F94-A4 supabase_auth_admin runs the hook');
end
$$;
reset role;
rollback to savepoint hook_admin;

savepoint hook_denied;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
select wall_test.expect_refused(
  $q$select public.custom_access_token_hook('{"user_id":"a0000000-0000-4000-8000-000000000001","claims":{}}'::jsonb)$q$,
  'F94-A4 authenticated runs the hook'
);
reset role;
rollback to savepoint hook_denied;

savepoint two_company_a;
select set_config('request.jwt.claims', (select claims::text from wall_test.hook_cases where case_name = 'two_a'), true);
set local role authenticated;
select wall_test.check_single_company('11111111-1111-4111-8111-111111111111'::uuid, '22222222-2222-4222-8222-222222222222'::uuid);
reset role;
rollback to savepoint two_company_a;

savepoint two_company_b;
select set_config('request.jwt.claims', (select claims::text from wall_test.hook_cases where case_name = 'two_b_chosen'), true);
set local role authenticated;
select wall_test.check_single_company('22222222-2222-4222-8222-222222222222'::uuid, '11111111-1111-4111-8111-111111111111'::uuid);
do $$
declare v_rows integer;
begin
  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"member_in_b"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-2222-4000-8000-000000000004'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A4 member role in chosen company B writes no approval decision (rows=%s)', v_rows));
end
$$;
reset role;
rollback to savepoint two_company_b;

savepoint two_company_none;
select set_config('request.jwt.claims', (select claims::text from wall_test.hook_cases where case_name = 'two_none'), true);
set local role authenticated;
select wall_test.check_no_rows();
reset role;
rollback to savepoint two_company_none;

-- 6. F94-A5: member, support and worker fail to write an approval decision;
-- only the owner's session can.
savepoint a5_member;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'member', 'a0000000-0000-4000-8000-000000000002'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer; v_status text;
begin
  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"member_should_not"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A5 member writes %s approval decision(s)', v_rows));
  select status into v_status from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_status = 'pending', 'F94-A5 member leaves the approval pending');

  perform wall_test.expect_refused(
    $q$update public.memberships set role = 'owner' where user_id = 'a0000000-0000-4000-8000-000000000002'::uuid$q$,
    'F94-A5 member promotes itself to owner in public.memberships'
  );

  perform wall_test.expect_refused(
    $q$insert into public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in) values ('11111111-1111-4111-8111-111111111111'::uuid, 'approval-member-decide', 'location-a', 'run-a', '{"kind":"plan_build"}'::jsonb, 'approved', '{"kind":"owner","id":"member_should_not"}'::jsonb, now(), 'app')$q$,
    'F94-A5 member inserts an already-decided approval'
  );

  insert into public.approvals (id, company_id, approval_id, location_id, run_id, request, status)
  values ('1000000e-1111-4000-8000-000000000001'::uuid, '11111111-1111-4111-8111-111111111111'::uuid, 'approval-member-ask', 'location-a', 'run-a',
    '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-a"},"plan":"Asked by a member","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending');
  perform wall_test.ok('F94-A5 member may ask (a pending approval only), and cannot decide');
end
$$;
reset role;
release savepoint a5_member;

-- F112-A3: only the owner writes model connections, with a direct write too.
savepoint f112_owner_writes;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'member', 'a0000000-0000-4000-8000-000000000002'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer;
begin
  update public.model_connections set address = 'https://member.example.test', chosen = true, healthy = true;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F112-A3 member changes %s model connection(s)', v_rows));
  perform wall_test.expect_refused(
    $q$insert into public.model_connections (company_id, connection_id, connection_name, kind, address, key_name) values ('11111111-1111-4111-8111-111111111111'::uuid, 'member-made', 'Member made', 'provider_style', 'https://member.example.test', 'MODEL_KEY_A')$q$,
    'F112-A3 member adds a model connection'
  );
end
$$;
reset role;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
begin
  -- The route saves with an upsert as the signed-in owner.
  insert into public.model_connections (company_id, connection_id, connection_name, kind, address, key_name, chosen) values
    ('11111111-1111-4111-8111-111111111111'::uuid, 'model-a', 'Model A', 'provider_style', 'https://model-a.example.test', 'MODEL_KEY_A', false),
    ('11111111-1111-4111-8111-111111111111'::uuid, 'owner-made', 'Owner made', 'provider_style', 'https://owner.example.test', 'MODEL_KEY_A2', true)
  on conflict (company_id, connection_id) do update set chosen = excluded.chosen;
  perform wall_test.ok('F112-A3 a member adds and changes no model connection; the owner does');
end
$$;
reset role;
rollback to savepoint f112_owner_writes;

-- Supabase grants new tables in public to authenticated by default, so the
-- rules must refuse even when the write privilege is present.
savepoint default_grants;
grant insert, update, delete on public.companies, public.memberships to authenticated;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'member', 'a0000000-0000-4000-8000-000000000002'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer;
begin
  update public.memberships set role = 'owner' where user_id = 'a0000000-0000-4000-8000-000000000002'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A5 member promotes itself to owner in public.memberships with default grants (rows=%s)', v_rows));
end
$$;
reset role;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer;
begin
  update public.companies set app_on = true where company_id = '11111111-1111-4111-8111-111111111111'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94 owner switches its own company app on in public.companies with default grants (rows=%s)', v_rows));
end
$$;
reset role;
rollback to savepoint default_grants;

savepoint a5_support;
insert into public.support_windows (company_id, support_account, reason, started_at, expires_at)
values ('11111111-1111-4111-8111-111111111111', 'd0000000-0000-4000-8000-000000000001', 'Open window', now(), now() + interval '60 minutes');
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'support', 'd0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer; v_count bigint; v_status text;
begin
  select count(*) into v_count from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_count = 1, 'F94-A5 support reads the company whose window is open');
  select count(*) into v_count from public.approvals where company_id = '22222222-2222-4222-8222-222222222222'::uuid;
  perform wall_test.require(v_count = 0, 'F94-A5 support reads nothing of the other company');

  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"support_should_not"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A5 support writes %s approval decision(s)', v_rows));
  select status into v_status from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_status = 'pending', 'F94-A5 support leaves the approval pending');

  perform wall_test.expect_refused(
    $q$insert into public.approvals (company_id, approval_id, location_id, run_id, request) values ('11111111-1111-4111-8111-111111111111'::uuid, 'approval-support-ask', 'location-a', 'run-a', '{"kind":"plan_build"}'::jsonb)$q$,
    'F94-A5 support inserts an approval'
  );
  perform wall_test.expect_refused(
    $q$insert into public.notes (company_id, scope, text, author_id) values ('11111111-1111-4111-8111-111111111111'::uuid, 'company', 'Support write', 'd0000000-0000-4000-8000-000000000001'::uuid)$q$,
    'F94-A5 support inserts a note (support is read only on every table)'
  );
  perform wall_test.expect_refused(
    $q$insert into public.jobs (company_id, kind, request_key) values ('11111111-1111-4111-8111-111111111111'::uuid, 'light', 'support-job-000001')$q$,
    'F94-A5 support inserts a job in public.jobs (support is read only on jobs too)'
  );
  perform wall_test.expect_refused(
    $q$delete from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid$q$,
    'F94-A5 support deletes an approval'
  );
  perform wall_test.ok('F94-A5 support reads with the open window and writes nothing');
end
$$;
reset role;
rollback to savepoint a5_support;

-- F109-A1: a support session made inside a window reads nothing once the window
-- has ended, and another account's or another company's open window does not help it.
savepoint support_ended;
insert into public.support_windows (company_id, support_account, reason, started_at, expires_at) values
  ('11111111-1111-4111-8111-111111111111', 'd0000000-0000-4000-8000-000000000001', 'Ended window', now() - interval '60 minutes', now()),
  ('22222222-2222-4222-8222-222222222222', 'd0000000-0000-4000-8000-000000000001', 'Other company', now(), now() + interval '60 minutes');
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'support', 'd0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
select wall_test.check_no_rows();
do $$ begin perform wall_test.ok('F109-A1 a support session reads nothing after its window ends'); end $$;
reset role;
rollback to savepoint support_ended;

-- F109-A3: the one function that opens a window writes the window and its log line together.
savepoint window_log;
do $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_window constant uuid := '10000012-1111-4000-8000-0000000000aa';
begin
  perform public.app_open_support_window(v_window, v_a, 'support_demo', 'Check the page copy', now(), now() + interval '60 minutes');
  perform wall_test.require((select count(*) from public.support_windows where id = v_window and company_id = v_a) = 1, 'F109-A3 the window is stored');
  perform wall_test.require(
    (select count(*) from public.access_log
      where window_id = v_window and company_id = v_a and actor_kind = 'support' and actor_id = 'support_demo'
        and action = 'window_opened' and detail = '{"reason": "Check the page copy"}'::jsonb) = 1,
    'F109-A3 the window is in the log, once, with who and why');
  begin
    perform public.app_open_support_window(gen_random_uuid(), v_a, 'support_demo', '  ', now(), now() + interval '60 minutes');
    raise exception 'WALL FAIL: F109-A3 a window with no reason was opened';
  exception when raise_exception then
    if sqlerrm not like 'a support window needs a reason%' then raise; end if;
  end;
  perform wall_test.ok('F109-A3 every opened window is in the log; a window with no reason is refused');
end
$$;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
begin
  perform wall_test.require(
    (select count(*) from public.access_log where window_id = '10000012-1111-4000-8000-0000000000aa') = 1, 'F109-A3 the owner reads the log line');
  perform wall_test.expect_refused(
    $q$select public.app_open_support_window(gen_random_uuid(), '11111111-1111-4111-8111-111111111111', 'x', 'x', now(), now() + interval '60 minutes')$q$,
    'F109-A3 a signed-in session opens a window');
end
$$;
reset role;
rollback to savepoint window_log;

-- F109-A4: the real freeze. Vault is not there in a throwaway database, so its
-- table and its one way in are stood in for; the secret names come from the app's own name functions.
create or replace function wall_test.row_counts() returns jsonb
language plpgsql as $$
declare
  t record;
  v_count bigint;
  v_all jsonb := '{}'::jsonb;
begin
  for t in
    select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'ufa') and c.relkind = 'r'
  loop
    execute format('select count(*) from %I.%I', t.nspname, t.relname) into v_count;
    v_all := v_all || jsonb_build_object(t.nspname || '.' || t.relname, v_count);
  end loop;
  return v_all;
end;
$$;

savepoint freeze_company;
do $$
declare
  v_a constant uuid := '11111111-1111-4111-8111-111111111111';
  v_b constant uuid := '22222222-2222-4222-8222-222222222222';
  v_owner_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_before jsonb;
  v_boxes integer;
  v_out jsonb;
begin
  if to_regclass('vault.secrets') is null then
    create schema if not exists vault;
    create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, description text, secret text not null);
    create function vault.create_secret(new_secret text, new_name text, new_description text) returns uuid language sql as
      'insert into vault.secrets (secret, name, description) values ($1, $2, $3) returning id';
  end if;
  perform vault.create_secret('stand-in', public.caf_secret_name(v_a, 'caf_private_token'), 'Convert & Flow link');
  perform vault.create_secret('stand-in', public.app_connection_secret_name(v_a, 'MODEL_KEY_A'), 'Model connection key');
  perform vault.create_secret('stand-in', public.app_connection_secret_name(v_b, 'MODEL_KEY_B'), 'Model connection key');
  insert into public.jobs (company_id, kind, request_key, state, waiting_on) values
    (v_a, 'heavy', 'freeze-running', 'running', null),
    (v_a, 'light', 'freeze-waiting', 'waiting', 'owner'),
    (v_a, 'light', 'freeze-done', 'done', null);
  update public.companies set app_on = true where company_id = v_a;
  select count(*) into v_boxes from public.paired_boxes where company_id = v_a and revoked_at is null;
  perform wall_test.require(v_boxes > 0, 'F109-A4 company A has a live box to revoke');
  v_before := wall_test.row_counts();
  perform wall_test.require((v_before ->> 'public.chat_campaign_links')::int > 0, 'F109-A4 there is a campaign row to keep');

  v_out := public.app_freeze_company(v_a, 'admin_demo');
  perform wall_test.require(
    v_out @> jsonb_build_object('secrets_destroyed', 2, 'jobs_stopped', 3, 'boxes_revoked', v_boxes, 'campaigns_deleted', 0, 'already_frozen', false),
    format('F109-A4 the freeze reports what it did: %s', v_out));

  perform wall_test.require((select frozen_at is not null and not app_on from public.companies where company_id = v_a), 'F109-A4 company A is frozen and off');
  perform wall_test.require((select count(*) from vault.secrets where name like '%' || v_a::text || '%') = 0, 'F109-A4 every stored secret of A is gone');
  perform wall_test.require((select count(*) from vault.secrets where name like '%' || v_b::text || '%') = 1, 'F109-A4 the secret of B is kept');
  perform wall_test.require(
    (select count(*) from public.jobs where company_id = v_a and state = 'stopped' and stop_requested and waiting_on is null and reason = 'company frozen') = 3,
    'F109-A4 the queued, running and waiting jobs of A are stopped');
  perform wall_test.require((select state from public.jobs where company_id = v_a and request_key = 'freeze-done') = 'done', 'F109-A4 a finished job stays finished');
  perform wall_test.require((select count(*) from public.jobs where company_id = v_b and state = 'queued') = 1, 'F109-A4 the job of B is untouched');
  perform wall_test.require((select count(*) from public.paired_boxes where company_id = v_a and revoked_at is null) = 0, 'F109-A4 every box of A is revoked');
  perform wall_test.require((select count(*) from public.pairing_codes where company_id = v_a and used_at is null) = 0, 'F109-A4 no pairing code of A is left open');
  perform wall_test.require(
    wall_test.row_counts() = v_before || jsonb_build_object('public.access_log', (v_before ->> 'public.access_log')::int + 1),
    'F109-A4 no row of any table is deleted, and one log line is added');

  v_out := public.custom_access_token_hook(jsonb_build_object('user_id', v_owner_a, 'claims', '{"aal": "aal2"}'::jsonb)) -> 'claims';
  perform wall_test.require(v_out #> '{app_metadata,company_id}' is null, format('F109-A4 the owner of a frozen company gets no company: %s', v_out));

  v_out := public.app_freeze_company(v_a, 'admin_demo');
  perform wall_test.require(v_out @> '{"already_frozen": true, "secrets_destroyed": 0, "jobs_stopped": 0, "boxes_revoked": 0}', format('F109-A4 a second freeze does nothing more: %s', v_out));
  perform wall_test.require((select count(*) from public.access_log where company_id = v_a and action = 'freeze') = 1, 'F109-A4 the freeze is in the log once');
end
$$;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
select wall_test.check_no_rows();
select wall_test.expect_refused($q$select public.app_freeze_company('22222222-2222-4222-8222-222222222222', 'x')$q$, 'F109-A4 a signed-in session freezes a company');
do $$ begin perform wall_test.ok('F109-A4 the real freeze destroys secrets, stops jobs and sign-ins, and deletes no row'); end $$;
reset role;
rollback to savepoint freeze_company;

savepoint a5_worker;
set local role worker;
select public.worker_set_company('11111111-1111-4111-8111-111111111111'::uuid);
do $$
declare v_status text;
begin
  perform wall_test.require(not has_table_privilege('public.approvals', 'UPDATE'), 'F94-A5 worker has no update privilege on approvals');
  perform wall_test.require(not has_table_privilege('public.approvals', 'DELETE'), 'F94-A5 worker has no delete privilege on approvals');
  perform wall_test.expect_refused(
    $q$update public.approvals set status = 'approved', decided_by = '{"kind":"owner","id":"worker_should_not"}'::jsonb, decided_at = now(), decided_in = 'app' where id = '1000000d-1111-4000-8000-000000000003'::uuid$q$,
    'F94-A5 worker updates an approval decision'
  );
  perform wall_test.expect_refused(
    $q$delete from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid$q$,
    'F94-A5 worker deletes an approval'
  );
  perform wall_test.expect_refused(
    $q$insert into public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in) values ('11111111-1111-4111-8111-111111111111'::uuid, 'approval-worker-decide', 'location-a', 'run-a', '{"kind":"plan_build"}'::jsonb, 'approved', '{"kind":"owner","id":"worker_should_not"}'::jsonb, now(), 'app')$q$,
    'F94-A5 worker inserts a decided approval'
  );
  select status into v_status from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_status = 'pending', 'F94-A5 worker leaves the approval pending');

  insert into public.approvals (id, company_id, approval_id, location_id, run_id, request, status)
  values ('1000000e-1111-4000-8000-000000000002'::uuid, '11111111-1111-4111-8111-111111111111'::uuid, 'approval-worker-ask', 'location-a', 'run-a',
    '{"kind":"plan_build","action":"plan.build","object":{"kind":"campaign","id":"run-a"},"plan":"Asked by the worker","audience":"Owners","amount":null,"expires_at":"2026-12-23T14:30:00Z","undo":"Nothing goes live."}'::jsonb, 'pending');
  perform wall_test.ok('F94-A5 worker may ask (a pending approval only), and cannot decide');
end
$$;
reset role;
release savepoint a5_worker;

savepoint a5_owner;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, 'owner', 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer; v_row public.approvals%rowtype;
begin
  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"owner_demo_a"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 1, format('F94-A5 owner writes the approval decision (rows=%s)', v_rows));

  select * into v_row from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_row.status = 'approved', 'F94-A5 owner decision status is approved');
  perform wall_test.require(v_row.decided_by ->> 'kind' = 'owner', 'F94-A5 owner decision names the owner');
  perform wall_test.require(v_row.decided_by ->> 'id' = 'owner_demo_a', 'F94-A5 owner decision names the owner id');
  perform wall_test.require(v_row.decided_at is not null, 'F94-A5 owner decision carries a time');
  perform wall_test.require(v_row.decided_in = 'app', 'F94-A5 owner decision carries the place');

  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"owner_demo_a"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-2222-4000-8000-000000000004'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A5 owner writes %s decision(s) in the other company', v_rows));

  perform wall_test.expect_refused(
    format('update public.approvals set company_id = %L::uuid where id = %L::uuid', '22222222-2222-4222-8222-222222222222', '1000000d-1111-4000-8000-000000000001'),
    'F94-A5 owner moves an approval across the wall'
  );
  perform wall_test.expect_refused(
    $q$insert into public.approvals (company_id, approval_id, location_id, run_id, request, status, decided_by, decided_at, decided_in) values ('11111111-1111-4111-8111-111111111111'::uuid, 'approval-owner-decide', 'location-a', 'run-a', '{"kind":"plan_build"}'::jsonb, 'approved', '{"kind":"owner","id":"owner_demo_a"}'::jsonb, now(), 'app')$q$,
    'F94-A5 owner inserts an already-decided approval'
  );
  perform wall_test.ok('F94-A5 only the owner session writes an approval decision, and only inside its own company');
end
$$;
reset role;
release savepoint a5_owner;

-- A session with no role claim cannot decide either.
savepoint a5_no_role;
select set_config('request.jwt.claims', wall_test.claims_json('11111111-1111-4111-8111-111111111111'::uuid, null, 'a0000000-0000-4000-8000-000000000001'::uuid), true);
set local role authenticated;
do $$
declare v_rows integer;
begin
  update public.approvals
     set status = 'approved',
         decided_by = '{"kind":"owner","id":"no_role"}'::jsonb,
         decided_at = now(),
         decided_in = 'app'
   where id = '1000000d-1111-4000-8000-000000000001'::uuid;
  get diagnostics v_rows = row_count;
  perform wall_test.require(v_rows = 0, format('F94-A5 session with no role writes %s approval decision(s)', v_rows));
end
$$;
reset role;
rollback to savepoint a5_no_role;

-- 7. Final facts: no probe left behind; only the expected rows exist.
do $$
declare
  v_count bigint;
  v_status text;
begin
  select count(*) into v_count from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname::text = 'public' and c.relname::text like 'wall_probe%';
  perform wall_test.require(v_count = 0, format('F94-A3 %s probe object(s) left in public', v_count));

  perform wall_test.require((select count(*) from public.companies) = 2, 'F94-A1 companies row count unchanged at 2');
  perform wall_test.require((select count(*) from public.memberships) = 5, 'F94-A1 memberships row count unchanged at 5');
  perform wall_test.require((select count(*) from public.paired_boxes) = 2, 'F94-A1 paired_boxes row count unchanged at 2');
  perform wall_test.require((select count(*) from public.pairing_codes) = 2, 'F94-A1 pairing_codes row count unchanged at 2');
  perform wall_test.require((select count(*) from public.used_passes) = 2, 'F94-A1 used_passes row count unchanged at 2');
  perform wall_test.require((select count(*) from public.chats) = 2, 'F94-A1 chats row count unchanged at 2');
  perform wall_test.require((select count(*) from public.turns) = 2, 'F94-A1 turns row count unchanged at 2');
  perform wall_test.require((select count(*) from public.chat_campaign_links) = 2, 'F94-A1 chat_campaign_links row count unchanged at 2');
  perform wall_test.require((select count(*) from public.dashboards) = 2, 'F94-A1 dashboards row count unchanged at 2');
  perform wall_test.require((select count(*) from public.notes) = 2, 'F94-A1 notes row count unchanged at 2');
  perform wall_test.require((select count(*) from public.screen_prefs) = 2, 'F94-A1 screen_prefs row count unchanged at 2');
  perform wall_test.require((select count(*) from public.answer_marks) = 2, 'F94-A1 answer_marks row count unchanged at 2');
  perform wall_test.require((select count(*) from public.knowledge_files) = 2, 'F94-A1 knowledge_files row count unchanged at 2');
  perform wall_test.require((select count(*) from public.queued_messages) = 2, 'F94-A1 queued_messages row count unchanged at 2');
  perform wall_test.require((select count(*) from public.approvals) = 6, 'F94-A1 approvals row count is 6 (4 fixtures, 1 member ask, 1 worker ask)');
  perform wall_test.require((select count(*) from public.jobs) = 2, 'F94-A1 jobs row count unchanged at 2');
  perform wall_test.require((select count(*) from public.job_heartbeats) = 2, 'F94-A1 job_heartbeats row count unchanged at 2');
  perform wall_test.require((select count(*) from public.daily_usage) = 2, 'F94-A1 daily_usage row count unchanged at 2');
  perform wall_test.require((select count(*) from public.support_windows) = 2, 'F109 support_windows row count unchanged at 2');
  perform wall_test.require((select count(*) from public.access_log) = 2, 'F109 access_log row count unchanged at 2');
  perform wall_test.require((select count(*) from public.secret_reads) = 2, 'F109 secret_reads row count unchanged at 2');
  perform wall_test.require((select count(*) from public.files) = 2, 'F108 files row count unchanged at 2');

  perform wall_test.require((select app_on from public.companies where company_id = '11111111-1111-4111-8111-111111111111'::uuid) = false, 'F94 company A app stays off');
  perform wall_test.require((select role from public.memberships where user_id = 'a0000000-0000-4000-8000-000000000002'::uuid) = 'member', 'F94-A5 member role stays member');

  select status into v_status from public.approvals where id = '1000000d-1111-4000-8000-000000000001'::uuid;
  perform wall_test.require(v_status = 'pending', 'F94-A5 approval A-1 is still pending');
  select status into v_status from public.approvals where id = '1000000d-1111-4000-8000-000000000003'::uuid;
  perform wall_test.require(v_status = 'approved', 'F94-A5 approval A-2 is approved');
  select status into v_status from public.approvals where id = '1000000d-2222-4000-8000-000000000004'::uuid;
  perform wall_test.require(v_status = 'pending', 'F94-A5 approval B-2 is still pending');

  select count(*) into v_count from public.approval_queue where company_id = '11111111-1111-4111-8111-111111111111'::uuid;
  perform wall_test.require(v_count > 0, 'approval_queue shows company A pending approvals');
  select count(*) into v_count from public.approval_queue where company_id = '22222222-2222-4222-8222-222222222222'::uuid;
  perform wall_test.require(v_count > 0, 'approval_queue shows company B pending approvals');
  perform wall_test.ok('F94 final facts hold and nothing leaked across the wall');
end
$$;

rollback;

\echo 'WALL TEST PASS'
