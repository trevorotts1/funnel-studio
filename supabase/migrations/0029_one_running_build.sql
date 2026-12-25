-- Only a job that runs holds a company's one building place (0003_jobs.sql counted one that waits on the owner too, so a
-- job that waited for a sign-in held up every page). Same name, so 0003 finds it there. Safe to run again.
do $$
begin
  if exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'jobs_one_heavy_per_company' and indexdef like '%waiting%') then
    drop index public.jobs_one_heavy_per_company;
    create unique index jobs_one_heavy_per_company on public.jobs (company_id) where kind = 'heavy' and state = 'running';
  end if;
end
$$;

-- An unlink, or a dead sign-in: every page job that needs the link waits with the plain line. A dead sign-in leaves the work
-- that is given none alone, also while it runs (WORKS_WITHOUT_SIGN_IN in apps/web/src/lib/jobs.ts has the same names).
-- Same name and values as in 0020_server_grants.sql, so its grants stay.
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
     and j.state in ('queued', 'running')
     and not (
       exists (select 1 from public.caf_connections c where c.company_id = p_company_id and c.state = 'needs_attention')
       and coalesce(j.payload ->> 'command', '') ~ ('"--action", "(page\.build|page\.build_version_b|page\.change_by_asking|page\.change_text'
         || '|page\.check|page\.picture|page_set\.build|pages\.plan|picture\.make|picture\.collect|picture\.store)"')
     );
end
$$;
