-- The company files of a heavy job.
--
-- A job's sandbox reads and writes its run folder in the private bucket
-- company-files, at companies/<company id>/runs/<run id>/..., with a token the
-- app signs for that one job (apps/web/src/lib/job-runner.ts). The token's role
-- is job_files and its company_id claim names the one company; the server key,
-- which opens every company's files, never enters a sandbox. A frozen company
-- opens nothing, because app_company_id() answers null for it.
--
-- Supabase Storage is not there in the throwaway PostgreSQL of the wall test,
-- so the bucket and its rules are made only where it is. Safe to apply twice.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'job_files') then
    create role job_files nologin nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;
end
$$;
grant usage on schema public to job_files;
grant execute on function public.app_company_id() to job_files;
grant execute on function public.app_company_is_frozen(uuid) to job_files;

do $$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    return;
  end if;

  insert into storage.buckets (id, name, public)
  values ('company-files', 'company-files', false)
  on conflict (id) do nothing;

  -- Supabase's own way to give Storage one more role.
  grant job_files to authenticator;
  grant anon to job_files;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and policyname = 'job_files_read'
  ) then
    create policy job_files_read on storage.objects for select to job_files
      using (bucket_id = 'company-files' and name like 'companies/' || public.app_company_id()::text || '/%');
    create policy job_files_add on storage.objects for insert to job_files
      with check (bucket_id = 'company-files' and name like 'companies/' || public.app_company_id()::text || '/%');
    create policy job_files_change on storage.objects for update to job_files
      using (bucket_id = 'company-files' and name like 'companies/' || public.app_company_id()::text || '/%')
      with check (bucket_id = 'company-files' and name like 'companies/' || public.app_company_id()::text || '/%');
  end if;
end
$$;
