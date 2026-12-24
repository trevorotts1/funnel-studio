-- DBREAL — two faults only a real database shows. Safe to apply twice.

-- 1. The server key's own grants. Supabase used to grant every new table in
--    schema public to service_role by itself; new projects no longer do
--    (changelog 45329), and then the app cannot read or write one company, chat
--    or job (42501). The three append-only oversight tables keep the narrower
--    grants of 0007_oversight.sql. Tables of later migrations get the same.
do $$
declare
  t text;
begin
  for t in
    select c.relname from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      and c.relname not in ('support_windows', 'access_log', 'secret_reads')
  loop
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end
$$;
alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
grant select on public.approval_queue, public.chat_overview to service_role;

grant execute on function public.app_heartbeat_job(uuid, uuid, integer, timestamptz, timestamptz) to service_role;
grant execute on function public.app_bump_daily_usage(uuid, date, integer, bigint, integer) to service_role;
-- The row rules ask these as the signed-in session.
grant execute on function public.app_company_id(), public.app_role(), public.app_live_topic(text) to authenticated;

-- 2. A dead sign-in or an unlink with more than one page job. 0008_vault.sql
--    moved them all to 'waiting', but jobs_one_heavy_per_company (0003_jobs.sql)
--    lets a company have one, so the whole call failed with 23505 and the
--    link stayed as it was. Now the running job waits, or else the oldest queued
--    one; the others stay queued behind it with the same plain line.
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
   where j.id = (
     select n.id from public.jobs n
      where n.company_id = p_company_id and n.kind = 'heavy' and n.state in ('queued', 'running')
        and not exists (
          select 1 from public.jobs w
           where w.company_id = p_company_id and w.kind = 'heavy' and w.state = 'waiting'
        )
      order by n.state = 'running' desc, n.sort_seq
      limit 1
   );
  update public.jobs j
     set reason = p_line,
         updated_at = now()
   where j.company_id = p_company_id
     and j.kind = 'heavy'
     and j.state = 'queued';
end
$$;
