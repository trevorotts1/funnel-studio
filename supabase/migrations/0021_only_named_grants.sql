-- LIVETEST — only the rights the row rules cover. Safe to apply twice.
--
-- A real Supabase project may give anon and authenticated every right on each
-- new table, sequence and function in schema public by itself. The row rules
-- still refuse what they do not name, but TRUNCATE is outside every row rule
-- and the wall test asks for both locks.
do $$
declare
  t record;
  v_keep text;
begin
  -- A plain test database has no anon role and no such defaults.
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    return;
  end if;

  -- A signed-in session keeps a command it holds only where a row rule names it.
  for t in
    select c.oid, c.relname, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')
  loop
    select string_agg(want, ', ') into v_keep
      from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) want
     where has_table_privilege('authenticated'::name, t.oid, want)
       and case when t.relkind = 'v' then want = 'SELECT' else exists (
         select 1 from pg_policies p
          where p.schemaname = 'public' and p.tablename = t.relname and p.permissive = 'PERMISSIVE'
            and p.cmd in (want, 'ALL') and 'authenticated'::name = any(p.roles)
       ) end;
    execute format('revoke all on public.%I from anon, authenticated', t.relname);
    if v_keep is not null then
      execute format('grant %s on public.%I to authenticated', v_keep, t.relname);
    end if;
  end loop;

  -- Nobody uses the database before signing in.
  execute 'revoke all on all sequences in schema public from anon';
  execute 'revoke execute on all functions in schema public from anon';

  -- Tables, sequences and functions of later migrations start with no right at all.
  execute 'alter default privileges in schema public revoke all on tables from anon, authenticated';
  execute 'alter default privileges in schema public revoke all on sequences from anon, authenticated';
  execute 'alter default privileges in schema public revoke execute on functions from anon, authenticated';
end
$$;
