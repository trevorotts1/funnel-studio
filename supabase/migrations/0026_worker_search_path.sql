-- The app's engine reaches the database through the transaction pooler, which may hand every
-- transaction another connection, so a search_path set once on a connection does not hold.
-- The login itself carries it, as each job login already does (0015_job_logins.sql).
-- Safe to run again.
alter role worker set search_path = ufa, public;
