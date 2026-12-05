# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` on every table (omitted below for brevity), money as integer minor units.

Extensions: `btree_gist` (for the double-booking constraint), `citext` (case-insensitive email).
