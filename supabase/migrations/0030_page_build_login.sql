-- PAGE-REPAIRS-4 — the login of a page build lasts as long as the build may.
--
-- A page that goes back to its writer needs more than the 30 minutes a job had;
-- lib/job-runner.ts gives a page build 90. This lets app_open_job_login (0015)
-- open a login for up to 5400 seconds and changes nothing else in it: its rules,
-- its owner and who may call it stay as they are.
--
-- Safe to apply twice. Apply it before the app that asks for 90 minutes.

do $$
declare
  v_function regprocedure := 'public.app_open_job_login(uuid, integer, integer, text)';
  v_text text := replace(replace(pg_get_functiondef(v_function),
    'not between 1 and 1800 ', 'not between 1 and 5400 '), 'lasts 1 to 1800 seconds', 'lasts 1 to 5400 seconds');
begin
  if v_text not like '%not between 1 and 5400 %' then
    raise exception 'app_open_job_login is not the function of 0015';
  end if;
  execute v_text;
end
$$;
