-- F108 — files and the private preview (Design 11, C15).
--
-- One private bucket with one folder per company. Files live at
-- <company_id>/... in the bucket and every files row carries company_id with
-- row rules on. The bucket is created only where Supabase Storage exists; the
-- throwaway PostgreSQL of the wall test has no storage schema. Every
-- statement is safe to apply twice: the second run creates and changes nothing.

create table if not exists public.files (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  storage_path text not null check (char_length(storage_path) between 1 and 1024),
  file_name text not null check (char_length(file_name) between 1 and 240),
  mime_type text not null check (char_length(mime_type) between 1 and 120),
  bytes bigint not null check (bytes >= 0),
  kind text not null check (kind in ('upload', 'picture', 'look', 'page', 'run')),
  created_by uuid,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  unique (company_id, storage_path),
  check (storage_path like company_id::text || '/%')
);
create index if not exists files_company_created_idx on public.files (company_id, created_at desc);

alter table public.files enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'files' and policyname = 'files_company_isolation'
  ) then
    execute $policy$create policy files_company_isolation on public.files for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'files' and policyname = 'files_write_roles_insert'
  ) then
    execute $policy$create policy files_write_roles_insert on public.files as restrictive for insert to authenticated with check (public.app_role() in ('owner', 'member'))$policy$;
    execute $policy$create policy files_write_roles_update on public.files as restrictive for update to authenticated using (public.app_role() in ('owner', 'member')) with check (public.app_role() in ('owner', 'member'))$policy$;
    execute $policy$create policy files_write_roles_delete on public.files as restrictive for delete to authenticated using (public.app_role() in ('owner', 'member'))$policy$;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'files' and policyname = 'files_worker_isolation'
  ) then
    execute $policy$create policy files_worker_isolation on public.files for all to worker using (company_id = public.worker_company_id()) with check (company_id = public.worker_company_id())$policy$;
  end if;
end
$$;

grant select, insert, update, delete on public.files to authenticated;
grant select, insert, update, delete on public.files to worker;

do $$
begin
  if exists (select 1 from information_schema.schemata where schema_name = 'storage')
     and exists (
       select 1 from information_schema.tables
       where table_schema = 'storage' and table_name = 'buckets'
     ) then
    insert into storage.buckets (id, name, public)
    values ('funnel-studio-files', 'funnel-studio-files', false)
    on conflict (id) do nothing;
  end if;
end
$$;
