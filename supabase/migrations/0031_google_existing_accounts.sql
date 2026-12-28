-- Google sign-in is for existing accounts only. Supabase's before-user-created
-- hook calls this function before creating a user; a new Google account is refused.
-- Safe to apply twice.

create or replace function public.hook_reject_google_signups(event jsonb)
returns jsonb
language plpgsql
stable
as $$
declare
  provider text;
begin
  provider := event->'user'->'app_metadata'->>'provider';
  if provider = 'google' then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'message', 'Google sign-in is for existing accounts only. Use the email sign-in code.',
        'http_code', 403
      )
    );
  end if;
  return '{}'::jsonb;
end;
$$;

revoke all on function public.hook_reject_google_signups(jsonb) from public;
grant execute on function public.hook_reject_google_signups(jsonb) to supabase_auth_admin;
