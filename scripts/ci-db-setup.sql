-- A disposable test database for the database suites (Alina's review of PR #4, comment #25).
-- Run once on a fresh, empty Postgres with pgvector (the CI service container, created new for every run and thrown
-- away after it), as its superuser. NEVER run against M Moser's Supabase or any database that holds real data:
-- the suites drop and recreate their tables.
--
-- It mirrors what the app expects on Supabase (docs/CONTRACTOR_ACCESS.md): a shared slidevault_developer role that
-- every connection switches to (server/db.ts), one schema of our own, and pgvector for meaning search (vector.sql).
create role slidevault_developer nologin;
grant slidevault_developer to current_user;
create schema slidevault_ci authorization slidevault_developer;
create extension if not exists vector;
