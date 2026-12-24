-- F112-A3 - only the owner adds, chooses, tests or changes a model connection.
--
-- 0009_connections.sql let a member write model_connections with their own
-- session, past the route that refuses them; the job runner then sends the
-- stored key to the chosen address. Safe to apply twice.

alter policy model_connections_write_roles_insert on public.model_connections
  with check (public.app_role() = 'owner');
alter policy model_connections_write_roles_update on public.model_connections
  using (public.app_role() = 'owner') with check (public.app_role() = 'owner');
