-- OWNERID: which person a pairing code, and the box paired with it, signs in.
--
-- Command Center's pass names its own owner id, which is not an auth user id.
-- The admin names the owner by email when making the pairing code; the server
-- stores that person's auth user id here and copies it onto the paired box.
-- Null means no owner was named: the app refuses that box's passes. Safe to
-- apply twice; the row rules and grants of both tables are unchanged.

alter table public.pairing_codes add column if not exists owner_user_id uuid;
alter table public.paired_boxes add column if not exists owner_user_id uuid;
