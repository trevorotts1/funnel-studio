-- CF-8 - the model each connection talks to, as its owner typed it.
--
-- The engine's connection test and chat turns need a model name. A connection
-- added before this column has none and stays null. The row rules and grants of
-- 0009_connections.sql cover it. Safe to apply twice.

alter table public.model_connections add column if not exists model text check (
  char_length(model) between 1 and 200
  and position(E'\n' in model) = 0
  and position(E'\r' in model) = 0
);
