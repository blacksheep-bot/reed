# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name
  email       citext,
  phone       text,
  currency    char(3)     NOT NULL DEFAULT 'USD',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

-- practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',  -- owner/manager/practitioner
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

-- practitioner weekly availability (local time in business timezone)
CREATE TABLE practitioner_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  deleted_at   timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- time off / blocked time
CREATE TABLE practitioner_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  period       tstzrange   NOT NULL,
  reason       text,
  deleted_at   timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- services
CREATE TABLE services (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  description   text,
  duration_min  integer     NOT NULL CHECK (duration_min > 0),
  buffer_min    integer     NOT NULL DEFAULT 0 CHECK (buffer_min >= 0),
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),
  deposit_cents integer     NOT NULL DEFAULT 0,       -- 0 = no deposit required
  active        boolean     NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint  NOT NULL,
  practitioner_id           bigint  NOT NULL,
  service_id         bigint  NOT NULL,
  price_cents_override integer CHECK (price_cents_override >= 0),
  deleted_at         timestamptz,
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- customers (scoped per business)
CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

-- recurring appointment series: the rule; occurrences are materialized as appointments
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint          NOT NULL,
  practitioner_id bigint         NOT NULL,
  service_id     bigint          NOT NULL,
  customer_id    bigint          NOT NULL,
  freq           recurrence_freq NOT NULL,
  interval_n     smallint        NOT NULL DEFAULT 1 CHECK (interval_n > 0),  -- every N days/weeks/months
  by_weekday     smallint[],                  -- weekly only, 0 = Sunday; NULL = weekday of starts_on
  start_time     time            NOT NULL,    -- local time in businesses.timezone
  starts_on      date            NOT NULL,    -- local date of first occurrence
  until_on       date,                        -- inclusive end date, or
  max_count      integer         CHECK (max_count > 0),  -- total occurrences; both NULL = open-ended
  generated_through date,                     -- occurrences exist up to this local date
  notes          text,
  cancelled_at   timestamptz,
  created_at     timestamptz     NOT NULL DEFAULT now(),
  updated_at     timestamptz     NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  CHECK (until_on IS NULL OR until_on >= starts_on),
  CHECK (until_on IS NULL OR max_count IS NULL),          -- one end condition at most
  CHECK (by_weekday IS NULL OR (freq = 'weekly' AND by_weekday <@ ARRAY[0,1,2,3,4,5,6]::smallint[]))
);
CREATE INDEX ON appointment_series (business_id);
CREATE INDEX ON appointment_series (generated_through) WHERE cancelled_at IS NULL AND deleted_at IS NULL;

-- appointments
CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot
  deposit_cents integer    NOT NULL DEFAULT 0,                 -- snapshot
  notes        text,
  series_id    bigint,                         -- NULL = one-off appointment
  occurrence_date date,                        -- original local date in the series (stays put if moved)
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  CHECK (ends_at > starts_at),
  -- composite FKs keep every reference inside the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

-- payments: one row per money movement (deposit charge or refund)
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint         NOT NULL,
  appointment_id  bigint         NOT NULL,
  kind            payment_kind   NOT NULL,
  status          payment_status NOT NULL DEFAULT 'pending',
  amount_cents    integer        NOT NULL CHECK (amount_cents > 0),  -- always positive
  currency        char(3)        NOT NULL,
  provider        text           NOT NULL DEFAULT 'stripe',
  provider_ref    text,                       -- e.g. PaymentIntent / Refund id
  refund_of       bigint,                     -- the deposit being refunded
  reason          text,
  idempotency_key text           NOT NULL,         -- safe retries, no double charge
  created_at      timestamptz    NOT NULL DEFAULT now(),
  updated_at      timestamptz    NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  UNIQUE (business_id, id),
  -- not partial on purpose: a soft-deleted payment must still block a duplicate charge
  UNIQUE (business_id, idempotency_key),
  UNIQUE (business_id, provider, provider_ref),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refund_of)      REFERENCES payments(business_id, id),
  -- refunds must point at a deposit; deposits must not
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- net paid per appointment = succeeded deposits - succeeded refunds
CREATE VIEW appointment_balances AS
SELECT a.business_id, a.id AS appointment_id,
       a.deposit_cents AS deposit_due_cents,
       COALESCE(SUM(CASE p.kind WHEN 'deposit' THEN p.amount_cents
                                WHEN 'refund'  THEN -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.business_id = a.business_id AND p.appointment_id = a.id
                    AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.business_id, a.id;

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
-- one appointment per series date (not partial: a deleted occurrence must not be regenerated)
CREATE UNIQUE INDEX appointments_series_occurrence ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL;
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period);
CREATE INDEX ON practitioner_time_off (business_id);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);
CREATE INDEX ON practitioner_services (business_id, service_id);
CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
-- uniqueness only among live rows, so a soft-deleted row doesn't block re-use
CREATE UNIQUE INDEX businesses_slug_live      ON businesses (slug)                 WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX practitioners_email_live  ON practitioners (business_id, email) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX customers_email_live      ON customers (business_id, email)     WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id) WHERE deleted_at IS NULL;

-- query-pattern indexes (see "Indexes" section)
CREATE INDEX appointments_practitioner_calendar ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX appointments_pending ON appointments (business_id, starts_at)
  WHERE status = 'pending' AND deleted_at IS NULL;
CREATE INDEX appointments_service ON appointments (service_id);
CREATE INDEX customers_phone ON customers (business_id, phone) WHERE phone IS NOT NULL AND deleted_at IS NULL;

-- audit log: append-only, one row per insert/update/delete/soft_delete/restore
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint      NOT NULL,           -- tenant (businesses.id for the businesses table)
  table_name  text        NOT NULL,
  row_id      bigint      NOT NULL,
  action      text        NOT NULL CHECK (action IN ('insert','update','delete','soft_delete','restore')),
  old_data    jsonb,
  new_data    jsonb,
  actor       text,                           -- from app.actor_id, NULL for system/migrations
  txid        bigint      NOT NULL DEFAULT txid_current(),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON audit_log (business_id, created_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, created_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o jsonb; n jsonb; act text := lower(TG_OP);
BEGIN
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NULL; END IF;  -- no-op update
    IF o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
    ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN act := 'restore';
    END IF;
  END IF;
  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data, actor)
  VALUES (
    (COALESCE(n, o) ->> CASE WHEN TG_TABLE_NAME = 'businesses' THEN 'id' ELSE 'business_id' END)::bigint,
    TG_TABLE_NAME, (COALESCE(n, o) ->> 'id')::bigint, act, o, n,
    NULLIF(current_setting('app.actor_id', true), ''));
  RETURN NULL;
END $$;

-- turn DELETE into a soft delete; set app.hard_delete = 'on' (e.g. for GDPR erasure) to really delete
CREATE FUNCTION soft_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.hard_delete', true) = 'on' THEN RETURN OLD; END IF;
  EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL',
                 TG_TABLE_SCHEMA, TG_TABLE_NAME) USING OLD.id;
  RETURN NULL;  -- cancels the physical delete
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
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioner_working_hours','practitioner_time_off',
    'services','practitioner_services','customers','appointment_series','appointments','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER a_soft_delete BEFORE DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION soft_delete()', t);
    EXECUTE format('CREATE TRIGGER z_audit AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END $$;

-- audit_log: tenants may read their own rows; inserts come from the triggers
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read   ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::bigint);
CREATE POLICY audit_insert ON audit_log FOR INSERT WITH CHECK (true);

-- row-level security: the app sets app.business_id per connection/transaction
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['practitioners','practitioner_working_hours','practitioner_time_off','services',
    'practitioner_services','customers','appointment_series','appointments','payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (business_id = current_setting('app.business_id')::bigint)
      WITH CHECK (business_id = current_setting('app.business_id')::bigint)$p$, t);
  END LOOP;
END $$;
-- Use a non-superuser, non-BYPASSRLS role for the app.
-- Per request: SET LOCAL app.business_id = '42'; SET LOCAL app.actor_id = 'user:17';
```

## Indexes

| Query pattern | Index that serves it |
|---|---|
| Is this practitioner free in `[start, end)`? (booking check, availability search) | The exclusion constraint's GiST index on `(practitioner_id, tstzrange)`. It covers only `pending`/`confirmed` rows, which is what a conflict check needs. |
| Practitioner calendar for a day or week, any status | `appointments_practitioner_calendar (practitioner_id, starts_at)` |
| Business-wide schedule for a day or week | `appointments (business_id, starts_at)` |
| Customer history and upcoming visits | `appointments (customer_id, starts_at)` |
| Pending bookings awaiting confirmation | `appointments_pending`, a small partial index on `status = 'pending'` |
| Working hours for a practitioner (availability) | `practitioner_working_hours (business_id, practitioner_id)` |
| Time off overlapping a range | GiST `practitioner_time_off (practitioner_id, period)` |
| Who can perform a service, and which services a practitioner offers | `practitioner_services_live (practitioner_id, service_id)` and `(business_id, service_id)` |
| Look up a business by slug (public booking page) | `businesses_slug_live` |
| Find a customer by email or phone | `customers_email_live`, `customers_phone` |
| Payments for an appointment, refunds for a deposit | `payments (business_id, appointment_id)`, `payments (refund_of)` |
| Webhook lookup and retry by provider id or idempotency key | The unique constraints on `payments` |
| Series occurrence lookup and generator duplicate check | `appointments_series_occurrence (series_id, occurrence_date)` |
| Series that need extending | `appointment_series (generated_through)`, partial on live series |
| Audit history for one row, or a tenant's recent activity | `audit_log (table_name, row_id, created_at DESC)` and `(business_id, created_at DESC)` |

- **Tenant first.** Most btree indexes lead with `business_id`, because RLS adds `business_id = ...` to every query. The exceptions lead with `practitioner_id` or `customer_id`. Those ids are already unique across tenants, so the extra column adds nothing.
- **Partial on `deleted_at IS NULL`.** Reads filter on it anyway, and the indexes stay smaller. A query that omits the filter can't use these indexes, so keep it in the default scope.
- **Why both the GiST index and the btree calendar index.** The exclusion index is partial on active statuses, so the planner can't use it for "show everything including cancelled". The btree one is cheap and covers that case.
- **Foreign keys.** Postgres doesn't index FK columns automatically. The composite `(business_id, ...)` FKs are covered by the tenant-led indexes above. `appointments.service_id` gets its own index so that checking or deleting a service doesn't scan `appointments`.
- **Not indexed on purpose.** Appointment `status` alone (low selectivity), `customers.full_name` (add a `pg_trgm` GIN index if you need fuzzy name search), and `audit_log` JSON contents.
- **Check with data.** Confirm with `EXPLAIN (ANALYZE, BUFFERS)` on realistic volumes, and drop indexes that `pg_stat_user_indexes` shows are never used.

## Rationale

- **Multi-tenant by `business_id`.** `businesses` is the tenant root. Every other table, including the join and child tables (`practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `payments`), carries its own `business_id` column, and the view exposes it too.
- **Composite FKs everywhere.** Each parent has `UNIQUE (business_id, id)`, and every child references `(business_id, parent_id)`. A row can't point at another tenant's row, including payments to appointments and refunds to deposits.
- **Per-tenant uniqueness.** Payment `idempotency_key` and `(provider, provider_ref)` are unique per business, not globally.
- **Row-level security** is enabled on all tenant tables, keyed on `app.business_id`. The app must connect as a role without `BYPASSRLS` and set `SET LOCAL app.business_id` per transaction. `businesses` itself is not under RLS, so restrict who can read it in the app layer.
- **Composite FKs on `appointments`.** `UNIQUE (business_id, id)` on parents plus composite FKs make it impossible to book a practitioner, service or customer from a different business.
- **Double-booking prevented in the database.** A GiST exclusion constraint on `(practitioner_id, time range)` rejects overlaps under concurrency, which app-level checks can't guarantee. It applies only to active statuses, so cancelled slots are reusable.
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. Working hours are local `time` values interpreted in `businesses.timezone`, so DST is handled correctly.
- **Money as integer cents.** This avoids float errors. `appointments.price_cents` is a snapshot, so later price changes don't rewrite history.
- **`practitioner_services` join table.** This models who can do what, with an optional per-practitioner price override.
- **Customers per business.** A customer is a record in one business, which avoids cross-tenant data leaks. Add a global `users` table later if customers need a login across businesses.
- **Soft state vs. soft delete.** `status`/`cancelled_at` (appointments) and `active` (practitioners, services) are business states. `deleted_at` is separate and means "removed".
- **Soft deletes on every table.** Each table has a nullable `deleted_at`. A `BEFORE DELETE` trigger turns any `DELETE` into `UPDATE ... SET deleted_at = now()`, so existing code keeps working. To restore, set `deleted_at = NULL`. For a real erasure, run `SET LOCAL app.hard_delete = 'on'` first.
- **Uniqueness only among live rows.** Slugs, emails and the join-table pair use partial unique indexes (`WHERE deleted_at IS NULL`), so deleted rows don't block re-use. The join table got a surrogate `id` because a primary key can't be partial. Payment `idempotency_key` and `(provider, provider_ref)` stay unconditionally unique on purpose.
- **Soft deletes don't cascade.** `ON DELETE CASCADE` never fires, because no row is physically removed. Deleting a business, practitioner or customer leaves its children live. Soft-delete the children in the same transaction, or filter on the parent's `deleted_at` in queries. Every read query needs `deleted_at IS NULL`. Consider a live view per table, or add the filter in the ORM's default scope. The double-booking constraint and `appointment_balances` already ignore deleted rows.
- **Audit log.** The `audit_log` table gets one row per insert, update, delete, soft delete and restore, written by a trigger on every table. It stores old and new row as `jsonb`, the tenant, the table and row id, the transaction id, and the actor. The app sets the actor with `SET LOCAL app.actor_id`. No-op updates are skipped. Soft deletes and restores are labeled as such, not as plain updates.
- **Audit log is append-only.** Triggers reject `UPDATE`, `DELETE` and `TRUNCATE`. A superuser can still disable the triggers, so also `REVOKE` write access from the app role and ship the log to external storage if you need tamper-evidence. RLS lets a tenant read only its own entries.
- **Audit cost.** Full row snapshots are simple but grow quickly. Partition `audit_log` by month and archive old partitions if volume gets large. Audit rows contain personal data (customer emails, phones), so a hard erasure must also scrub `old_data`/`new_data`.
- **`citext` for emails and slugs.** Uniqueness is case-insensitive. Note that `UNIQUE (business_id, email)` allows multiple NULLs.
- **Identity bigint keys.** They are compact and fast. Switch to UUIDs if you expose IDs publicly.
- **Payments as an append-only ledger.** Each deposit and each refund is its own `payments` row with a positive amount. Net paid is derived (`appointment_balances`), so partial and multiple refunds work and nothing is overwritten.
- **Deposit snapshot.** `services.deposit_cents` is the default. `appointments.deposit_cents` copies it at booking time, so later price changes don't affect existing bookings.
- **Refunds link to their deposit** via `refund_of`, and a CHECK ties `kind` to it. Enforce "refunds ≤ deposit paid" in app code inside a transaction that locks the deposit row (`SELECT ... FOR UPDATE`). A plain CHECK can't see other rows.
- **Idempotency and provider ids.** `idempotency_key` is unique, so retries can't double-charge. `(provider, provider_ref)` is unique, so webhook replays are safe. Set `status` from provider webhooks, not just from the client response.
- **Refund policy lives in app code** (for example, full refund if cancelled 24h or more ahead). The schema only records what happened. Cancelling an appointment does not auto-refund.
- **No card data stored.** Only provider references, which keeps you out of PCI scope.
- **Recurring appointments = rule + materialized occurrences.** `appointment_series` stores the rule (daily/weekly/monthly, every N, optional weekdays, end by date or count, or open-ended). Each occurrence is a normal `appointments` row linked by `series_id`. That way the double-booking constraint, payments, status and reporting all work unchanged.
- **Local-time rule, UTC instants.** The series stores `start_time` as local time in the business timezone. The generator converts each date to `timestamptz` itself, so a 09:00 weekly slot stays at 09:00 across DST changes.
- **Rolling horizon.** For open-ended series, a job extends occurrences (for example 6 months ahead) and records `generated_through`. The partial index finds series that need extending.
- **Exceptions are just edits.** Moving or cancelling one occurrence changes only that row. `occurrence_date` keeps the original slot, so the generator doesn't recreate it. The unique index on `(series_id, occurrence_date)` isn't partial, so soft-deleted occurrences are not regenerated either.
- **Conflicts.** If an occurrence hits the exclusion constraint, insert each one in a savepoint and skip or report the conflicts. The schema doesn't store skipped dates.
- **Editing a series.** "This and following": set `until_on` on the old series and create a new one from that date. Then update or cancel the future occurrences of the old series. "Whole series": update the future, non-completed occurrences. Cancelling a series sets `cancelled_at` and cancels future occurrences in the same transaction. Past occurrences are never touched.
- **Deposits and prices.** Each occurrence snapshots its own price and deposit, so you can charge per visit. Whether to charge a deposit once per series is app policy.
- **Possible extensions.** Multi-location (`locations` table), balance-due payments at the visit, tips, reminders, and multi-service appointments (an `appointment_items` table).

## Changelog

1. **Base schema**: businesses, practitioners, services, customers, appointments, with rationale.
2. **Payments**: deposits and refunds in an append-only `payments` ledger.
3. **Multi-tenant**: `business_id` on every table, composite FKs, per-tenant uniqueness, RLS. *Still in the design.*
4. **Recurring appointments**: `appointment_series` plus materialized occurrences.
5. **Indexes**: query-to-index table and notes.
6. **Soft delete and audit**: `deleted_at` on all tables, `audit_log` with triggers.
