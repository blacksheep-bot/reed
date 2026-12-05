# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` and a nullable `deleted_at timestamptz` (soft delete) on every table (both omitted below for brevity unless relevant). Money is integer minor units. Every change is recorded in `audit_log` by trigger.

Tenancy rule: every table except `businesses` (the tenant root) has `business_id uuid not null references businesses`. Each parent table (`practitioners`, `services`, `customers`, `appointment_series`, `appointments`, `payments`) is unique on (`id`, `business_id`), and every child references its parents with composite FKs that include `business_id`, so a row can never point at another business's data. Put `business_id` first in indexes and in uniqueness constraints. Optionally add row-level security per table, e.g. `using (business_id = current_setting('app.business_id')::uuid)`, with the app setting it per request.

Extensions: `btree_gist` (for the double-booking constraint), `citext` (case-insensitive email).
