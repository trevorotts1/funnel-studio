-- A box may hold the account's id and key and no page builder sign-in: only putting a page into
-- Convert & Flow needs that one, and the job that does asks the owner for it then (lib/job-runner.ts).
-- With no sign-in given, one the same account already has stays, and one of another account goes.
-- Same name and values as in 0008_vault.sql, so its grants stay. Safe to run again.
create or replace function public.caf_store_link(
  p_company_id uuid,
  p_location_id text,
  p_private_token text,
  p_signin_token text
)
returns public.caf_connections
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_location text := public.caf_check_one_line(p_location_id, 'location_id', 512);
  v_private text := public.caf_check_one_line(p_private_token, 'private_token', 8192);
  v_row public.caf_connections%rowtype;
begin
  if p_company_id is null then
    raise exception 'caf_company_id_required' using errcode = '22023';
  end if;
  if p_signin_token is not null then
    perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_signin_token'),
                                  public.caf_check_one_line(p_signin_token, 'signin_token', 8192));
  elsif not exists (
    select 1 from vault.decrypted_secrets s
     where s.name = public.caf_secret_name(p_company_id, 'caf_location_id') and s.decrypted_secret = v_location
  ) then
    delete from vault.secrets s where s.name = public.caf_secret_name(p_company_id, 'caf_signin_token');
  end if;
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_location_id'), v_location);
  perform public.caf_put_secret(public.caf_secret_name(p_company_id, 'caf_private_token'), v_private);
  insert into public.caf_connections (company_id, state, note, linked_at, updated_at)
  values (p_company_id, 'linked', null, now(), now())
  on conflict (company_id) do update
    set state = 'linked',
        note = null,
        linked_at = coalesce(public.caf_connections.linked_at, now()),
        updated_at = now()
  returning * into v_row;
  return v_row;
end
$$;
