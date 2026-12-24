-- What a new Supabase project has before the first migration, and nothing of the app's own. Two things differ from
-- the wall test's plain database, because they are what breaks: the migrations run as a user that is no superuser,
-- and new tables and functions of schema public are granted to nobody (Supabase's default for new projects since
-- 30 May 2026), so every grant the app needs must be in a migration.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role supabase_auth_admin nologin;
create role authenticator login noinherit;
create role migrator login createrole createdb bypassrls;
grant anon, authenticated, service_role to authenticator;
grant anon, authenticated, service_role, supabase_auth_admin, authenticator to migrator with admin option;
grant pg_signal_backend to migrator;
grant create on database postgres to migrator;
alter schema public owner to migrator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role migrator revoke execute on functions from public;

create schema auth;
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
grant usage on schema auth to public;

-- The Vault as the migrations' user has it: values go in through its two functions only. Kept plain here.
create schema vault;
create table vault.secrets (
  id uuid primary key default gen_random_uuid(), name text unique, description text not null default '', secret text not null
);
create view vault.decrypted_secrets as select *, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
returns uuid language sql security definer as
  $$ insert into vault.secrets (secret, name, description) values ($1, $2, $3) returning id $$;
create function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null)
returns void language sql security definer as
  $$ update vault.secrets set secret = coalesce($2, secret), name = coalesce($3, name), description = coalesce($4, description) where id = $1 $$;
grant usage on schema vault to migrator;
grant select, delete on vault.secrets, vault.decrypted_secrets to migrator;

-- Realtime and Storage, as far as the migrations touch them.
create schema realtime authorization migrator;
create table realtime.messages (topic text, extension text, payload jsonb, event text, private boolean);
alter table realtime.messages owner to migrator;
create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void language sql security definer as
  $$ insert into realtime.messages (payload, event, topic, private, extension) values ($1, $2, $3, $4, 'broadcast') $$;
grant usage on schema realtime to public;
grant select on realtime.messages to authenticated;
create schema storage authorization migrator;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (bucket_id text, name text);
alter table storage.buckets owner to migrator;
alter table storage.objects owner to migrator;
alter table storage.objects enable row level security;
grant usage on schema storage to anon, authenticated;
grant select, insert, update on storage.objects to anon, authenticated;

-- Supabase lets the migrations' user put policies on these two tables but not change them: they belong to its own
-- services, their row rules are already on, and "alter table" stops the whole migration, even when nothing changes.
alter table realtime.messages enable row level security;
create function public.not_the_owner() returns event_trigger language plpgsql as $$
declare
  v_table text;
begin
  select object_identity into v_table from pg_event_trigger_ddl_commands() where object_identity in ('realtime.messages', 'storage.objects');
  if found then
    raise exception 'must be owner of table %', v_table using errcode = '42501';
  end if;
end
$$;
create event trigger not_the_owner on ddl_command_end when tag in ('ALTER TABLE') execute function public.not_the_owner();
