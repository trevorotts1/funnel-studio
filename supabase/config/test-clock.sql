-- The Test app's clock. Vercel wakes /api/keeper on the Production deployment only, so on Test the Test
-- database does it once a minute (Supabase Cron and pg_net). Never run this on Live: Vercel is the clock there.
-- release.yml applies it to Test alone, after the migrations; applying it again changes nothing.
--
-- No key is here. The job reads two values from the Test project's Vault on each run, so a new value counts at once:
--   test_app_address   the Test address (the same as APP_ADDRESS)
--   test_cron_secret   the Test CRON_SECRET
-- With no address in Vault each run is marked failed in Supabase's Cron page and nothing is called.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- The keeper works on for minutes after pg_net stops waiting: Vercel ends a call early only where
-- vercel.json sets supportsCancellation, and it must not be set for the keeper.
select cron.schedule('ufa-test-keeper', '* * * * *', $job$
  select net.http_get(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'test_app_address'), '/') || '/api/keeper',
    headers := jsonb_build_object('Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'test_cron_secret')),
    timeout_milliseconds := 10000)
$job$);
