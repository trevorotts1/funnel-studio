-- TWOLOCKS — a support account's sign-in holds a company only after the second step.
--
-- Same hook as 0007_oversight.sql with one more condition: the support part asks
-- for Supabase's aal2 claim, as /admin does. An owner's or member's part is unchanged.
-- The rights on the function stay as 0007 gave them. Safe to apply twice.

create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb;
  v_user_id uuid;
  v_requested uuid;
  v_company_id uuid;
  v_company_role text;
begin
  claims := coalesce(event -> 'claims', '{}'::jsonb);

  begin
    v_user_id := nullif(event ->> 'user_id', '')::uuid;
    v_requested := nullif(coalesce(
      claims -> 'app_metadata' ->> 'chosen_company_id',
      claims -> 'app_metadata' ->> 'company_id',
      claims -> 'user_metadata' ->> 'chosen_company_id'
    ), '')::uuid;
  exception when invalid_text_representation then
    v_user_id := null;
    v_requested := null;
  end;

  if v_user_id is not null then
    if v_requested is not null then
      select m.company_id, m.role
        into v_company_id, v_company_role
        from public.memberships m
       where m.user_id = v_user_id
         and m.company_id = v_requested;
    elsif (select count(*) from public.memberships m where m.user_id = v_user_id) = 1 then
      select m.company_id, m.role
        into v_company_id, v_company_role
        from public.memberships m
       where m.user_id = v_user_id;
    end if;

    -- F109: a support account with no membership gets one company only after its
    -- second sign-in step, while its window is open, and only as the read-only role support.
    if v_company_id is null and claims ->> 'aal' = 'aal2' then
      select w.company_id
        into v_company_id
        from public.support_windows w
       where w.support_account = v_user_id::text
         and w.started_at <= now()
         and w.expires_at > now()
         and not public.app_company_is_frozen(w.company_id)
       order by w.started_at desc
       limit 1;
      if v_company_id is not null then
        v_company_role := 'support';
      end if;
    end if;

    -- F109: a frozen company cannot sign in; it gets no company and no role.
    if v_company_id is not null and public.app_company_is_frozen(v_company_id) then
      v_company_id := null;
      v_company_role := null;
    end if;
  end if;

  claims := jsonb_set(
    claims,
    '{app_metadata}',
    case when jsonb_typeof(claims -> 'app_metadata') = 'object' then claims -> 'app_metadata' else '{}'::jsonb end,
    true
  );
  if v_company_id is not null then
    claims := jsonb_set(claims, '{app_metadata,company_id}', to_jsonb(v_company_id::text), true);
    claims := jsonb_set(claims, '{app_metadata,company_role}', to_jsonb(v_company_role), true);
  else
    claims := claims #- '{app_metadata,company_id}';
    claims := claims #- '{app_metadata,company_role}';
    claims := claims - 'company_id';
  end if;

  return jsonb_set(event, '{claims}', claims, true);
end
$$;
