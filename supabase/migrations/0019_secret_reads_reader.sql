-- DBREAL — the hand-over of a Convert & Flow value writes its log line again.
--
-- 0007_oversight.sql made public.secret_reads with the column reader, so the
-- 'create table if not exists' in 0008_vault.sql (column read_by) did nothing
-- and every hand-over stopped with 42703. The function is 0008's, unchanged
-- except for that column. Safe to apply twice.

create or replace function public.caf_hand_over_secret(
  p_company_id uuid,
  p_secret_name text,
  p_job_id uuid,
  p_read_by text default 'job_runner'
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := public.caf_secret_name(p_company_id, public.caf_check_secret_name(p_secret_name));
  v_read_by text := public.caf_check_one_line(coalesce(p_read_by, 'job_runner'), 'read_by', 128);
  v_has_lease boolean;
  v_secret text;
begin
  if p_company_id is null or p_job_id is null then
    raise exception 'caf_company_and_job_required' using errcode = '22023';
  end if;

  select exists (
    select 1
      from public.jobs j
     where j.id = p_job_id
       and j.company_id = p_company_id
       and j.state = 'running'
       and j.attempts >= 1
       and j.lease_expires_at is not null
       and j.lease_expires_at > now()
  ) into v_has_lease;
  if not v_has_lease then
    raise exception 'no live job lease for that company' using errcode = 'P0001';
  end if;

  select ds.decrypted_secret into v_secret
    from vault.decrypted_secrets ds
   where ds.name = v_name;
  if v_secret is null then
    raise exception 'caf secret not found' using errcode = 'P0002';
  end if;

  insert into public.secret_reads (company_id, secret_name, job_id, reader, read_at)
  values (p_company_id, p_secret_name, p_job_id, v_read_by, now());
  return v_secret;
end
$$;
