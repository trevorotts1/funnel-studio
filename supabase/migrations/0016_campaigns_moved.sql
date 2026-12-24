-- MOVEIN: the one-time move of a client's box campaigns into the app (Design 7).
--
-- The door sets both columns when it has stored a move file from the box, an empty
-- one included. /admin does not switch a company on before that. The digest names the
-- file, so the same file sent again changes nothing. Safe to apply twice.

alter table public.companies add column if not exists campaigns_moved_at timestamptz;
alter table public.companies add column if not exists campaigns_move_digest text;
