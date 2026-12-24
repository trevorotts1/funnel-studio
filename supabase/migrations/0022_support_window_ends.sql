-- F109-A1 — a support session reads a company only while its window is open.
--
-- The sign-in hook (0017) gives a support account a company only inside an open
-- window, but the token it gives outlives the window. app_company_id() now asks
-- for the window at every read, so the row rules close when the window ends.
-- 0018 to 0021 belong to other changes. Safe to apply twice.

-- Security definer, like app_company_is_frozen(): the row rule of
-- support_windows itself asks app_company_id(), which would never end.
create or replace function public.app_support_window_is_open(p_support_account text, p_company_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.support_windows w
    where w.support_account = p_support_account
      and w.company_id = p_company_id
      and w.started_at <= now()
      and w.expires_at > now()
  );
$$;
revoke all on function public.app_support_window_is_open(text, uuid) from public;
do $$
begin
  if to_regrole('anon') is not null then
    revoke execute on function public.app_support_window_is_open(text, uuid) from anon;
  end if;
end
$$;
grant execute on function public.app_support_window_is_open(text, uuid) to authenticated;

-- Same answer as 0007_oversight.sql, with one more condition for support.
create or replace function public.app_company_id()
returns uuid
language plpgsql
stable
as $$
declare
  claim text;
  v_company uuid;
begin
  claim := coalesce(
    auth.jwt() -> 'app_metadata' ->> 'company_id',
    auth.jwt() ->> 'company_id'
  );
  v_company := nullif(claim, '')::uuid;
  if v_company is null or public.app_company_is_frozen(v_company) then
    return null;
  end if;
  -- An if of its own: the job_files role may not call the window function.
  if auth.jwt() -> 'app_metadata' ->> 'company_role' = 'support' then
    if not public.app_support_window_is_open(auth.jwt() ->> 'sub', v_company) then
      return null;
    end if;
  end if;
  return v_company;
end
$$;
