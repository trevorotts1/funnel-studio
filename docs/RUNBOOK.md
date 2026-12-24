# Runbook: backups, restore and the restore drill (F111, C18)

This runbook is for BlackCEO support. It covers the Test database and the
Live database of Funnel Studio. A restore is an emergency tool, run only on
Trevor's word. The build never runs a restore and never fills in the drill
date below.

## Backups

- Supabase's paid plan keeps one daily backup for 7 days. Going back to any
  minute needs the any-minute backup, at $100 a month per 7 days kept.
- DEFAULT: daily backups run from day one. The any-minute backup is switched
  on before the first paying client's data arrives; turning it on replaces the
  daily backups.
- A database backup does not hold the files in Storage. No second copy of
  uploaded files is kept.
- A restore brings back every company at once. It is an emergency tool only.
  For one company's mistake, use the engine's own undo and history; do not
  restore the whole database.

## Restore steps (in order)

Run these steps on the Test project first. On Live, wait for Trevor's word.

1. **Pause new work.** Set the kill switch so the keeper reports "paused" and
   no new job starts. Write down the UTC time you are restoring to (the
   restore point).
2. **Restore the Test database from its backup.** In Supabase, open the Test
   project's Backups page, choose the daily backup or the any-minute time you
   wrote down, and start the restore. Wait until Supabase reports that the
   restore has finished.
3. **Apply the migrations.** If the backup is older than the code at the
   current commit, apply `supabase/migrations/` in number order (or run
   `supabase db push` against the Test project). Every file is safe to apply
   twice.
4. **Check the database.** Run the company-wall test (`supabase/tests/walls.test.sql`)
   against the restored database, and open the Health page. Do not go on until
   the wall test passes and the keeper shows as beating.
5. **Turn the kill switch off.** The keeper starts queued jobs again. A job
   that was running when the restore began shows "picked up after a restart"
   and is carried on from its stored Results; a finished step is never run
   twice.
6. **Write down what does not match.** Compare the restored records with the
   uploaded files and with the restore point. List every record whose file is
   missing and every file whose record is gone, and send the list to the
   company's owner through BlackCEO support.

## What a restore does not bring back

A database restore does not bring back uploaded files. Uploaded files live in
Supabase Storage, and Storage is not part of a database backup. After a
restore, a record can point at a file that is missing, and a file can exist for
a record that is gone. Anything uploaded after the restore point is not
brought back, and no second copy of files is kept. The list in step 6 names
each mismatch so nobody mistakes a missing file for a lost record.

## Restore drill on Test

Restore drill on Test: date: NOT DONE | result: NOT DONE

Trevor does this drill once on the Test project and then replaces `NOT DONE`
with the date and the result. The build never fills this date in. Until the
drill is done, the line stays NOT DONE.

## Health page access

The Health page at `/health` is for BlackCEO support only. A support-role
session may open it, and so may the people named in `BLACKCEO_SUPPORT_ACCOUNTS`
(the sign-in that opens `/admin`, no company needed) and the accounts listed in
`BLACKCEO_SUPPORT_IDS`. Every other caller gets no company
data. Alerts from the Health page go to BlackCEO support only.
