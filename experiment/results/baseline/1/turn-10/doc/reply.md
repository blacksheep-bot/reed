# Bookings App – Postgres Schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;

-- Every table below has deleted_at (NULL = live). Uniqueness that should be reusable after a
-- delete is a partial unique index WHERE deleted_at IS NULL instead of a table constraint.

-- Businesses (tenants)
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        text        NOT NULL UNIQUE,             -- global on purpose: a deleted slug is never re-issued
  timezone    text        NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

-- Practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  full_name    text        NOT NULL,
  email        citext      NOT NULL,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean     NOT NULL DEFAULT true,       -- temporarily unavailable; not the same as deleted
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                              -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

-- Services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id),
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  deposit_cents    integer       NOT NULL DEFAULT 0,    -- 0 = no deposit required
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents BETWEEN 0 AND price_cents)
);

-- Which practitioners can perform which services (many-to-many)
CREATE TABLE practitioner_services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)
);
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id)
  WHERE deleted_at IS NULL;

-- Weekly recurring working hours
CREATE TABLE practitioner_working_hours (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  weekday          smallint    NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Sunday
  start_time       time        NOT NULL,
  end_time         time        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id)
);

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  during           tstzrange   NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id)
);

-- Customers (scoped per business)
CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- Recurring appointments: a series is the rule; each occurrence is a normal appointments row
-- (so overlap checks, payments and audit just work), generated ahead of time in a rolling window.
CREATE TABLE appointment_series (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  customer_id      bigint      NOT NULL,
  frequency        text        NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_count   smallint    NOT NULL DEFAULT 1 CHECK (interval_count > 0),   -- every N days/weeks/months
  by_weekday       smallint[],                          -- weekly: 0 = Sunday .. 6 = Saturday
  by_month_day     smallint    CHECK (by_month_day BETWEEN 1 AND 31),           -- monthly: day of month
  starts_on        date        NOT NULL,                -- first local date
  start_time       time        NOT NULL,                -- local wall-clock time
  timezone         text        NOT NULL,                -- snapshot of the business timezone
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  until_date       date,                                -- end by date, or ...
  occurrence_count integer     CHECK (occurrence_count > 0),                    -- ... by count, or neither = open-ended
  generated_through date,                               -- occurrences exist up to this local date
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (until_date IS NULL OR occurrence_count IS NULL),
  CHECK (until_date IS NULL OR until_date >= starts_on),
  CHECK (frequency <> 'weekly'  OR coalesce(cardinality(by_weekday), 0) > 0),
  CHECK (frequency <> 'monthly' OR by_month_day IS NOT NULL),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX ON appointment_series (business_id) WHERE deleted_at IS NULL;
CREATE INDEX ON appointment_series (generated_through) WHERE deleted_at IS NULL;   -- generator job

-- Occurrences the generator could not create (e.g. the practitioner was already booked), so the
-- app can show them to the customer or staff instead of silently dropping them.
CREATE TABLE appointment_series_skips (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  series_id        bigint      NOT NULL,
  occurrence_date  date        NOT NULL,
  reason           text        NOT NULL CHECK (reason IN ('conflict','time_off','closed','invalid_date')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id)
);
CREATE UNIQUE INDEX appointment_series_skips_live ON appointment_series_skips (series_id, occurrence_date)
  WHERE deleted_at IS NULL;

-- Appointments
CREATE TABLE appointments (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  customer_id      bigint      NOT NULL,
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  status           text        NOT NULL DEFAULT 'booked'
                   CHECK (status IN ('booked','confirmed','completed','cancelled','no_show')),
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),   -- snapshot at booking time
  currency         char(3)     NOT NULL,
  deposit_cents    integer     NOT NULL DEFAULT 0,                  -- snapshot of deposit due
  series_id        bigint,                                          -- set when generated from a series
  occurrence_date  date,                                            -- the series' local date this fills
  is_exception     boolean     NOT NULL DEFAULT false,              -- edited individually; series edits skip it
  notes            text,
  cancelled_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  CHECK (series_id IS NOT NULL OR NOT is_exception),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),
  -- a practitioner can't have two live, active overlapping appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('booked','confirmed') AND deleted_at IS NULL)
);

-- One row per occurrence, ever. Deliberately NOT filtered on deleted_at: a cancelled or deleted
-- occurrence keeps its row, so regenerating the series never resurrects it.
CREATE UNIQUE INDEX appointments_series_occurrence ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL;

-- Payments: an append-only ledger of money movements per appointment.
-- Deposits/balance payments are charges; refunds are separate rows pointing at the charge.
CREATE TABLE payments (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id         bigint      NOT NULL,
  appointment_id      bigint      NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('deposit','balance','refund')),
  refunds_payment_id  bigint,                                   -- set only for refunds
  amount_cents        integer     NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency            char(3)     NOT NULL,
  status              text        NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','succeeded','failed')),
  provider            text        NOT NULL DEFAULT 'stripe',
  provider_payment_id text,                                     -- e.g. PaymentIntent / Refund id
  failure_reason      text,
  refund_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  FOREIGN KEY (business_id, appointment_id)     REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  UNIQUE (business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_payment_id)       -- global, even for deleted rows: webhook idempotency
);

CREATE INDEX ON payments (appointment_id) WHERE deleted_at IS NULL;
CREATE INDEX ON payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL AND deleted_at IS NULL;

-- Net paid per appointment (live, succeeded charges minus live, succeeded refunds)
CREATE VIEW appointment_balances WITH (security_invoker = true) AS   -- PG15+: respects RLS of the caller
SELECT a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.status = 'succeeded'
                         THEN CASE WHEN p.kind = 'refund' THEN -p.amount_cents ELSE p.amount_cents END
                    END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.id;

-- Query-path indexes (see "Indexes" below for the pattern each one serves).
-- Partial on deleted_at IS NULL so soft-deleted rows don't bloat them.

-- Appointments
CREATE INDEX appointments_business_time     ON appointments (business_id, starts_at)     WHERE deleted_at IS NULL;
CREATE INDEX appointments_practitioner_time ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX appointments_customer_time     ON appointments (customer_id, starts_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX appointments_service           ON appointments (service_id)                  WHERE deleted_at IS NULL;
CREATE INDEX appointments_upcoming_open     ON appointments (starts_at)                   -- reminder / no-show jobs
  WHERE status IN ('booked','confirmed') AND deleted_at IS NULL;

-- Availability inputs
CREATE INDEX ON practitioner_working_hours (practitioner_id, weekday) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, during) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_services (service_id, practitioner_id) WHERE deleted_at IS NULL;  -- service -> who can do it

-- Lists and lookups
CREATE INDEX ON practitioners (business_id) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX ON services (business_id) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone) WHERE phone IS NOT NULL AND deleted_at IS NULL;
-- Optional fuzzy name search:
--   CREATE EXTENSION pg_trgm;
--   CREATE INDEX ON customers USING gin (full_name gin_trgm_ops) WHERE deleted_at IS NULL;

-- Series
CREATE INDEX ON appointment_series (customer_id)     WHERE deleted_at IS NULL;
CREATE INDEX ON appointment_series (practitioner_id) WHERE deleted_at IS NULL;

-- Payments
CREATE INDEX payments_business_created ON payments (business_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX payments_pending          ON payments (created_at)
  WHERE status = 'pending' AND deleted_at IS NULL;                 -- stale-payment sweeper

-- ---------------------------------------------------------------------------
-- Audit log: append-only record of every insert / update / soft delete / restore / hard delete.
-- No FK to businesses, so history survives a purge.
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  table_name       text        NOT NULL,
  record_id        bigint      NOT NULL,
  action           text        NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data         jsonb,                                  -- NULL on insert
  new_data         jsonb,                                  -- NULL on hard delete
  changed_columns  text[],                                 -- update-type actions only
  actor            text        NOT NULL DEFAULT 'system',  -- e.g. 'practitioner:42', 'webhook:stripe'
  txid             bigint      NOT NULL DEFAULT txid_current(),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (business_id, table_name, record_id, created_at DESC);
CREATE INDEX ON audit_log (business_id, created_at DESC);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old    jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  v_new    jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  v_row    jsonb := COALESCE(v_new, v_old);
  v_action text;
  v_cols   text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(n.key ORDER BY n.key) INTO v_cols
    FROM jsonb_each(v_new) AS n WHERE v_old -> n.key IS DISTINCT FROM n.value;
    IF v_cols IS NULL THEN RETURN NULL; END IF;             -- no-op update: nothing to record
  END IF;

  v_action := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN v_old ->> 'deleted_at' IS NULL     AND v_new ->> 'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN v_old ->> 'deleted_at' IS NOT NULL AND v_new ->> 'deleted_at' IS NULL     THEN 'restore'
    ELSE 'update' END;

  INSERT INTO audit_log (business_id, table_name, record_id, action, old_data, new_data, changed_columns, actor)
  VALUES (
    (CASE WHEN TG_TABLE_NAME = 'businesses' THEN v_row ->> 'id' ELSE v_row ->> 'business_id' END)::bigint,
    TG_TABLE_NAME, (v_row ->> 'id')::bigint, v_action, v_old, v_new, v_cols,
    COALESCE(NULLIF(current_setting('app.actor', true), ''), 'system')
  );
  RETURN NULL;                                              -- AFTER trigger: return value ignored
END $$;

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','practitioner_services',
    'practitioner_working_hours','practitioner_time_off','customers',
    'appointment_series','appointment_series_skips','appointments','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER audit_%1$s AFTER INSERT OR UPDATE OR DELETE ON %1$I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Row-level security: the app sets the tenant and actor per transaction with
--   SELECT set_config('app.business_id', '<id>', true), set_config('app.actor', 'practitioner:42', true);
-- Every tenant table (all except businesses and audit_log) gets the same policy.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['practitioners','services','practitioner_services','practitioner_working_hours',
    'practitioner_time_off','customers','appointment_series','appointment_series_skips',
    'appointments','payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING      (business_id = current_setting('app.business_id')::bigint)
      WITH CHECK (business_id = current_setting('app.business_id')::bigint)$p$, t);
  END LOOP;
END $$;

-- The tenant root: a session can only see its own business row.
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING      (id = current_setting('app.business_id')::bigint)
  WITH CHECK (id = current_setting('app.business_id')::bigint);

-- Audit log: a tenant can read and append its own entries; there is no UPDATE/DELETE policy.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read   ON audit_log FOR SELECT USING (business_id = current_setting('app.business_id')::bigint);
CREATE POLICY audit_append ON audit_log FOR INSERT WITH CHECK (business_id = current_setting('app.business_id')::bigint);
```

## Indexes

Every query below also gets `business_id = current_setting('app.business_id')` from row-level security. Where a more selective column already implies the tenant (`practitioner_id`, `customer_id`, `series_id`), the index leads with that column instead of `business_id`. Indexes are partial on `deleted_at IS NULL` so soft-deleted rows stay out of them.

| Query pattern | Index | Notes |
|---|---|---|
| Calendar for a business (day / week / month range) | `appointments_business_time (business_id, starts_at)` | Range scan on `starts_at`. |
| One practitioner's calendar, including cancelled and completed | `appointments_practitioner_time (practitioner_id, starts_at)` | The exclusion constraint's gist index only covers `booked` / `confirmed`, so it can't serve this. |
| "Is this slot free?" at booking time | the `EXCLUDE USING gist` index on `(practitioner_id, tstzrange)` | Doubles as the overlap lookup for active appointments, and is the real double-booking guard. |
| Customer history and upcoming | `appointments_customer_time (customer_id, starts_at DESC)` | Newest first, with `LIMIT`. |
| Reports and joins by service | `appointments_service (service_id)` | Also serves the foreign-key check if a service is ever purged. |
| Reminder, confirmation and no-show jobs, across all tenants | `appointments_upcoming_open (starts_at)` | Tiny, since it only holds open appointments. These jobs must run as a role that bypasses RLS, or loop per business and set `app.business_id`. |
| Availability: practitioner's hours for a weekday | `(practitioner_id, weekday)` on `practitioner_working_hours` | A handful of rows per practitioner. |
| Availability: time off overlapping a window | gist `(practitioner_id, during)` on `practitioner_time_off` | Uses `&&`. Needs `btree_gist`, which is already installed. |
| Which practitioners offer a service, and which services a practitioner offers | `(service_id, practitioner_id)` plus the live unique `(practitioner_id, service_id)` | One index per direction. |
| Customer lookup by email or phone | `customers_email_live (business_id, email)` and `(business_id, phone)` | Email is the unique index already. Fuzzy name search is a commented-out optional trigram index. |
| Active practitioners and services for a business | partial `(business_id) WHERE is_active` | Used by booking-page dropdowns. |
| Public booking page by business slug | `businesses.slug` unique constraint | Global, so one lookup. |
| Occurrences of a series, including "this and following" | `appointments_series_occurrence (series_id, occurrence_date)` | The unique index doubles as the range-scan index. |
| Generator job: which series need extending | `appointment_series (generated_through)` | Scanned on a schedule. |
| A customer's or practitioner's series | `appointment_series (customer_id)` and `(practitioner_id)` | |
| Payments for an appointment | `payments (appointment_id)` | |
| Refunds of a payment, for the refund-limit check | `payments (refunds_payment_id)` | Partial, since only refunds have it. |
| Webhook handling by provider id | `UNIQUE (provider, provider_payment_id)` | Also the idempotency guard. |
| Revenue and finance reports by date | `payments_business_created (business_id, created_at)` | |
| Stale `pending` payments | `payments_pending (created_at)` | Partial, so very small. |
| History of one record | `audit_log (business_id, table_name, record_id, created_at DESC)` | |
| Recent activity feed | `audit_log (business_id, created_at DESC)` | |

**Deliberately not indexed:**
- Foreign-key columns that are never queried and only matter when a parent is hard-deleted, such as `appointment_series.service_id`. Postgres doesn't index referencing columns automatically, so a purge of those parents scans the child table. That is fine for a rare maintenance job.
- Trash and restore views (`deleted_at IS NOT NULL`). Add a partial index per table, `ON t (business_id, deleted_at) WHERE deleted_at IS NOT NULL`, if you build one.
- `audit_log` is write-heavy and will grow fastest. If it gets large, partition by month and consider a BRIN index on `created_at` in place of the second btree.

**Costs and checks:**
- Each index adds write cost. `appointments` carries the most (five partial indexes, the exclusion index, and the unique occurrence index). Run `EXPLAIN (ANALYZE, BUFFERS)` against real data, and drop any index that `pg_stat_user_indexes` shows as unused after a few weeks.
- I haven't benchmarked any of this. The choices come from the expected access patterns, not measured load.

## Rationale

- **Multi-tenancy via `business_id` on every table.** `businesses` is the tenant root; all other tables (including the child tables `practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `appointment_series`, `appointment_series_skips`, `payments` and `audit_log`) carry a non-null `business_id`. Composite FKs `(business_id, x_id)` make it impossible for any row to reference a row from a different business. That includes a refund pointing at another tenant's payment.
- **Isolation is enforced twice.** (1) Composite FKs guarantee referential integrity within a tenant. (2) Row-level security, with `FORCE` so even the table owner is subject to it, filters every query by `app.business_id`, so a missing `WHERE business_id = …` in app code can't leak data. Caveats: superusers and roles with `BYPASSRLS` ignore RLS, so the app should connect as a plain role. Set the variable with `set_config(..., true)` inside a transaction when using a connection pooler in transaction mode. If it's unset, `current_setting` errors, so queries fail closed.
- **Tenant-scoped uniqueness.** Emails and similar are unique per `(business_id, …)`, not globally. Practitioner email uniqueness is therefore per business. A person who works at two businesses has two practitioner rows, and a global login would need a separate `users` table.
- **Not covered by RLS:** the `UNIQUE (provider, provider_payment_id)` constraint is global on purpose, since provider IDs are globally unique. Also, the appointment overlap exclusion is keyed on `practitioner_id`, which already belongs to exactly one business.
- **Soft deletes on every table** via a nullable `deleted_at` (NULL = live). A few consequences are handled in the schema:
  - Unique rules that should free up after a delete (emails and practitioner-service pairs) are **partial unique indexes** `WHERE deleted_at IS NULL`. A deleted customer's email can be reused.
  - The `practitioner_services` join table got a surrogate `id` (it previously used a composite primary key) so a soft-deleted link and a new one can coexist.
  - The no-double-booking exclusion ignores soft-deleted appointments, and the balance view and common indexes filter on `deleted_at IS NULL`.
  - Two uniques stay **global on purpose**: `businesses.slug` (a deleted slug is never handed to someone else) and `(provider, provider_payment_id)` (webhook idempotency).
- **What soft delete does not do for you.**
  - It does not cascade. `ON DELETE CASCADE` was dropped, because it only fires on a real delete, which would now be a rare purge. Soft-deleting a practitioner, customer or service leaves the dependent rows live, so the app must soft-delete or hide them itself.
  - Composite FKs still accept a reference to a soft-deleted parent, so the app must stop new appointments for a deleted customer or service.
  - RLS filters by tenant only, not by `deleted_at`, so restores and admin views still work. Normal reads must add `deleted_at IS NULL` (or go through views).
  - Soft-deleting a succeeded payment hides money from the balance view. I'd treat that as an app-level "never do this" and issue a refund row instead. The ledger table is soft-deletable only because you asked for everything to be.
- **`is_active` vs `deleted_at`.** `is_active` means temporarily unavailable (a practitioner on leave, a paused service). `deleted_at` means removed. Both are kept, since they behave differently in the UI.
- **Audit log** records every insert, update, soft delete, restore and hard delete on all 11 tables, written by one generic `AFTER` row trigger so no app code path can skip it. Each row stores the full `old_data` and `new_data` as `jsonb`, the list of `changed_columns`, the `txid` (to group changes from one transaction), and the `actor`.
  - A soft delete is detected as `deleted_at` going from NULL to set, so it is logged as `soft_delete` rather than a generic update. Clearing it is logged as `restore`.
  - No-op updates are skipped.
  - The actor is read from `app.actor`, which the app sets next to `app.business_id`, for example `practitioner:42` or `webhook:stripe`. It defaults to `system`.
  - It is append-only: update, delete and truncate are blocked by triggers, and RLS has no update or delete policy. The app role should also be granted only `SELECT, INSERT`.
  - It has no foreign key to `businesses`, so history survives a purge. It is tenant-scoped by RLS like everything else.
  - Cost: one extra insert per write and a lot of `jsonb`. On a busy system, partition `audit_log` by month and archive old partitions. Also consider excluding noisy columns from `old_data` and `new_data`. I haven't done either.
  - Sensitive fields (customer email, phone, notes) are copied into the log. Redact them or apply the same retention and erasure rules as the source tables if you have privacy obligations.
- **`timestamptz` everywhere**, with an IANA `timezone` on the business for display and for interpreting `practitioner_working_hours` (local `time` values). Store the instant, convert at the edges.
- **No double booking in the database.** The `EXCLUDE USING gist` constraint on `(practitioner_id, tstzrange)` rejects overlapping live, active appointments even under concurrent requests, which app-level checks can't guarantee. Cancelled, completed, no-show and soft-deleted rows are excluded so slots free up.
- **Recurring appointments: rule plus materialised occurrences.** `appointment_series` holds the rule (daily / weekly on given weekdays / monthly on a day, every N, ending by date, by count, or never). Each occurrence is an ordinary `appointments` row linked by `series_id`. That keeps the overlap constraint, deposits and refunds, soft deletes, the audit log and row-level security working per occurrence with no special cases. The cost is a generator job. It fills rows up to a rolling horizon (say 90 days) and records progress in `generated_through`. The job itself isn't in the schema.
- **Time zones and DST.** A series stores the local `start_time` plus a `timezone` snapshot, and the generator turns each local date into a `timestamptz`. A 9:00 weekly slot therefore stays at 9:00 local across daylight-saving changes, which a fixed UTC interval would not. Monthly rules on day 29 to 31 produce an `invalid_date` skip in shorter months. Local times that don't exist (spring-forward gap) need a generator policy, such as shifting forward.
- **Editing one, following, or all.** Editing a single occurrence updates its row and sets `is_exception = true`. "This and following" ends the old series with `until_date` and creates a new one, which keeps history accurate. "All" updates the series, then deletes and regenerates future occurrences that aren't exceptions, are still `booked` and have no payments. Paid ones need a decision (keep, or refund and reschedule).
- **Occurrences never come back by accident.** The unique index on `(series_id, occurrence_date)` ignores `deleted_at` on purpose. A cancelled or soft-deleted occurrence keeps its row, so regeneration can't recreate it. Problems at generation time (the practitioner was already booked, time off, closed) are written to `appointment_series_skips`, and the exclusion constraint is what actually prevents the double booking.
- **Pricing and deposits are per occurrence.** The series stores only `duration_minutes`. Each generated appointment snapshots price, currency and deposit from the service at generation time. A price change therefore applies to occurrences not yet generated, and existing ones keep their price. If you'd rather lock the price for the whole series, add price columns to `appointment_series` and copy from there. Each occurrence has its own deposit and payments.
- **Soft-deleting a series does not touch its occurrences.** Like every other soft delete here, the app must cancel or soft-delete the future appointments as well. Past ones stay as history.
- **Money as integer cents + currency.** It avoids float errors. Appointments **snapshot** price and currency, so later edits to a service don't rewrite history. `ends_at` is also stored rather than derived, for the same reason (duration changes).
- **`practitioner_services` join table** models who can perform what; availability = working hours − time off − existing appointments.
- **Customers are per business**, not global accounts. This is simplest and keeps privacy boundaries clear. If you later want cross-business logins, add a `users` table and a nullable `customers.user_id`.
- **Text + CHECK instead of enums** for `status`/`role`: easier to change in migrations.
- **`citext`** for case-insensitive unique emails. Nullable customer email still allows multiple walk-ins without one (NULLs don't collide in unique indexes).
- **Identity bigints** for PKs; swap to UUIDs if IDs are exposed publicly and you want them non-guessable.
- **Payments are a ledger, not a column.** Each charge or refund is its own row, so partial refunds, multiple refunds, and a deposit followed by a balance payment all work, and history is never overwritten. `amount_cents` is always positive; `kind` determines direction. A CHECK ties `refunds_payment_id` to `kind = 'refund'`.
- **Deposits are configured on the service and snapshotted on the appointment** (`deposit_cents`), like price, so changing a service's deposit doesn't alter existing bookings. Amount due = `deposit_cents` minus net paid.
- **Refund limits need a trigger or app check.** "Total succeeded refunds ≤ the original charge" can't be expressed as a plain constraint. Enforce it in a `BEFORE INSERT` trigger (locking the original payment row) or in the service layer inside a transaction. I haven't written this trigger.
- **Provider IDs are unique** `(provider, provider_payment_id)`, so retried webhooks are idempotent. Refunds start as `pending` and flip to `succeeded` or `failed` when the provider confirms.
- **Cancellation policy stays in app logic.** Whether a cancelled appointment's deposit is refunded or kept is a business rule. The schema just records what happened (a refund row or none).
- **Not included (add as needed):** locations/resources (rooms, chairs), saved payment methods, disputes/chargebacks, tips and taxes, reminders/notifications, and multi-service appointments (would need an `appointment_items` table).

## Changelog

1. **Initial schema:** businesses, staff, services, customers and appointments, with a rationale section.
2. **Payments:** a deposit and refund ledger, `deposit_cents` on services and appointments, and a balance view.
3. **Customer tagging:** `tags` and `customer_tags`. *Removed in step 7.*
4. **Multi-tenant:** `business_id` on every table, composite foreign keys, and row-level security.
5. **Rename:** staff became practitioners everywhere.
6. **Soft deletes and audit log:** `deleted_at` on every table, partial unique indexes, and an append-only `audit_log` with triggers.
7. **Tagging dropped:** `tags` and `customer_tags` removed, along with their indexes, policies, triggers and notes.
8. **Recurring appointments:** `appointment_series` and `appointment_series_skips`, plus series columns on `appointments`.
9. **Indexes section:** query patterns mapped to indexes.
10. **Changelog** (this section).
