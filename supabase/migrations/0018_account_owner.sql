-- ACCOUNT: one Convert & Flow account belongs to one company at a time.
--
-- Answers whether another company's live link holds this location. It says yes or
-- no only, never which company. Unlinking or freezing that company frees it.
-- Safe to apply twice.
create or replace function public.caf_account_is_free(p_company_id uuid, p_location_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_company_id is null or p_location_id is null then
    raise exception 'caf_company_and_location_required' using errcode = '22023';
  end if;
  return not exists (
    select 1 from vault.decrypted_secrets s
     where s.name like 'caf:%:caf\_location\_id'
       and s.name <> public.caf_secret_name(p_company_id, 'caf_location_id')
       and s.decrypted_secret = p_location_id
  );
end
$$;
revoke all on function public.caf_account_is_free(uuid, text) from public, authenticated;
do $$
begin
  if to_regrole('anon') is not null then
    execute 'revoke all on function public.caf_account_is_free(uuid, text) from anon';
  end if;
end
$$;
grant execute on function public.caf_account_is_free(uuid, text) to service_role;
