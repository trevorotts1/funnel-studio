-- What a Supabase project already has before the first migration runs, and nothing of the app's own:
-- its roles, its default grants, auth.jwt(), the Vault and the signal that makes the data API see new tables.
do $$
begin
  if to_regrole('anon') is null then create role anon nologin; end if;
  if to_regrole('authenticated') is null then create role authenticated nologin; end if;
  if to_regrole('service_role') is null then create role service_role nologin bypassrls; end if;
  if to_regrole('supabase_auth_admin') is null then create role supabase_auth_admin nologin; end if;
  if to_regrole('authenticator') is null then create role authenticator login noinherit; end if;
end
$$;
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  app_metadata jsonb not null default '{}',
  created_at timestamptz not null default now(),
  factors jsonb not null default '[]'
);
create table auth.one_time_codes (
  code_hash text primary key,
  user_id uuid not null references auth.users(id),
  used boolean not null default false
);
create table auth.sent_mail (
  email text not null,
  code text not null,
  sent_at timestamptz not null default now()
);

-- The Vault keeps its values encrypted; this throwaway copy keeps them plain, with the same names.
create schema vault;
create table vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text unique,
  description text not null default '',
  secret text not null
);
create view vault.decrypted_secrets as select id, name, description, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
returns uuid language sql as
  $$ insert into vault.secrets (secret, name, description) values ($1, $2, $3) returning id $$;
create function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null)
returns void language sql as
  $$ update vault.secrets set secret = coalesce($2, secret), name = coalesce($3, name),
     description = coalesce($4, description) where id = $1 $$;

create function public.pgrst_ddl_watch() returns event_trigger language plpgsql as
  $$ begin notify pgrst, 'reload schema'; end $$;
create event trigger pgrst_ddl_watch on ddl_command_end execute function public.pgrst_ddl_watch();
