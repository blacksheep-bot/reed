# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TYPE payment_status AS ENUM
  ('pending', 'succeeded', 'failed', 'refunded', 'partially_refunded');

CREATE TYPE refund_status AS ENUM
  ('pending', 'succeeded', 'failed');

CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

-- practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext      NOT NULL,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',  -- 'owner' | 'admin' | 'practitioner'
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                            -- target for composite FKs
);

-- practitioner weekly working hours (one row per block)
CREATE TABLE practitioner_availability (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,   -- local to business timezone
  end_time     time     NOT NULL,
  deleted_at   timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id),
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3)       NOT NULL DEFAULT 'USD',
  active           boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id bigint NOT NULL,
  practitioner_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  deleted_at  timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- customers (scoped per business)
CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

-- appointment_series: the recurrence rule; occurrences are materialized as appointments rows
CREATE TABLE appointment_series (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint          NOT NULL,
  practitioner_id bigint          NOT NULL,
  service_id      bigint          NOT NULL,
  customer_id     bigint          NOT NULL,
  frequency       recurrence_freq NOT NULL,
  interval_count  smallint        NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays        smallint[],                        -- weekly only; 0 = Sunday. null = weekday of starts_on
  starts_on       date            NOT NULL,          -- first date, in business timezone
  start_time      time            NOT NULL,          -- local wall-clock time, business timezone
  until_date      date,                              -- inclusive end; at most one of until_date / occurrence_count
  occurrence_count integer        CHECK (occurrence_count > 0),
  materialized_through date,                         -- horizon: occurrences exist up to this date
  notes           text,
  created_at      timestamptz     NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (until_date IS NULL OR occurrence_count IS NULL),
  CHECK (until_date IS NULL OR until_date >= starts_on),
  CHECK (weekdays IS NULL OR (frequency = 'weekly' AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

-- appointments
CREATE TABLE appointments (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint             NOT NULL,
  practitioner_id          bigint             NOT NULL,
  service_id        bigint             NOT NULL,
  customer_id       bigint             NOT NULL,
  starts_at         timestamptz        NOT NULL,
  ends_at           timestamptz        NOT NULL,
  status            appointment_status NOT NULL DEFAULT 'pending',
  price_cents       integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking
  deposit_cents     integer            NOT NULL DEFAULT 0,  -- snapshot at booking
  currency          char(3)            NOT NULL,
  notes             text,
  series_id         bigint,              -- null = one-off appointment
  occurrence_date   date,                -- the rule's local date for this slot; stays put if the slot is moved
  is_exception      boolean            NOT NULL DEFAULT false,  -- edited individually; skipped by series-wide updates
  cancelled_at      timestamptz,
  cancellation_reason text,
  created_at        timestamptz        NOT NULL DEFAULT now(),
  updated_at        timestamptz        NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  -- all parents must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

-- natural keys are unique among live rows only, so a soft-deleted row doesn't block reuse
CREATE UNIQUE INDEX ON businesses    (slug)                 WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ON practitioners (business_id, email)   WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ON customers     (business_id, email)   WHERE deleted_at IS NULL;

-- one occurrence per series per date (makes materialization idempotent)
CREATE UNIQUE INDEX ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ON appointment_series (business_id) WHERE deleted_at IS NULL;

CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (customer_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioners (business_id) WHERE active AND deleted_at IS NULL;
CREATE INDEX ON services (business_id) WHERE active AND deleted_at IS NULL;

-- payments: deposits taken against an appointment
CREATE TABLE payments (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id          bigint         NOT NULL,
  appointment_id       bigint         NOT NULL,
  customer_id          bigint         NOT NULL,
  amount_cents         integer        NOT NULL CHECK (amount_cents > 0),
  currency             char(3)        NOT NULL,
  status               payment_status NOT NULL DEFAULT 'pending',
  provider             text           NOT NULL,          -- e.g. 'stripe'
  provider_payment_id  text,                             -- PSP charge / intent id
  idempotency_key      text           NOT NULL,
  failure_reason       text,
  paid_at              timestamptz,
  created_at           timestamptz    NOT NULL DEFAULT now(),
  updated_at           timestamptz    NOT NULL DEFAULT now(),
  deleted_at           timestamptz,
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key)
);

-- refunds: one or more per payment (partial refunds allowed)
CREATE TABLE refunds (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id         bigint        NOT NULL,
  payment_id          bigint        NOT NULL,
  amount_cents        integer       NOT NULL CHECK (amount_cents > 0),
  status              refund_status NOT NULL DEFAULT 'pending',
  reason              text,
  provider_refund_id  text,
  idempotency_key     text          NOT NULL,
  refunded_at         timestamptz,
  created_at          timestamptz   NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider_refund_id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON refunds  (payment_id);
CREATE INDEX ON payments (customer_id);
CREATE INDEX ON payments (created_at) WHERE status = 'pending';   -- sweep for stuck payments

-- lookups added for the main query patterns (see Indexes)
CREATE INDEX ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_availability (practitioner_id, weekday) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_services (service_id) WHERE deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
CREATE INDEX ON appointment_series (materialized_through)
  WHERE until_date IS NULL AND occurrence_count IS NULL AND deleted_at IS NULL;  -- open-ended series needing extension

-- audit log: append-only record of every insert / update / soft delete / restore / hard delete
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  bigint,                  -- null for system-level changes
  table_name   text        NOT NULL,
  row_id       text,                    -- PK value(s); text so composite keys fit
  action       text        NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id     text,                    -- from SET LOCAL app.actor_id (app user, 'system', ...)
  request_id   text,                    -- from SET LOCAL app.request_id
  old_data     jsonb,
  new_data     jsonb
);
CREATE INDEX ON audit_log (business_id, occurred_at);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
    ELSE 'update' END;
  IF act = 'update' AND o = n THEN RETURN NULL; END IF;   -- no-op update
  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, request_id, old_data, new_data)
  VALUES (
    COALESCE((r->>'business_id')::bigint, CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint END),
    TG_TABLE_NAME,
    CASE WHEN r ? 'id' THEN r->>'id'
         WHEN TG_TABLE_NAME = 'practitioner_services' THEN (r->>'practitioner_id') || ',' || (r->>'service_id') END,
    act,
    current_setting('app.actor_id', true),
    current_setting('app.request_id', true),
    o, n);
  RETURN NULL;
END $$;

-- audit_log itself is append-only
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- attach to every table
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON businesses                 FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioners              FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_availability  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON services                   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services      FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON customers                  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON appointment_series         FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON appointments               FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON payments                   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON refunds                    FOR EACH ROW EXECUTE FUNCTION audit_row();
```

## Indexes

Indexes are partial (`WHERE deleted_at IS NULL`) where the query only wants live rows, which keeps them small and matches the soft-delete filter every query already carries.

| Query pattern | Index that serves it |
|---|---|
| Is this slot free? / overlap check for a practitioner | The `EXCLUDE USING gist (practitioner_id, tstzrange(...))` constraint doubles as the overlap index (pending/confirmed rows only) |
| A practitioner's calendar for a date range, any status | `appointments (practitioner_id, starts_at)` |
| Business-wide agenda for a day or week | `appointments (business_id, starts_at)` |
| A customer's booking history | `appointments (customer_id, starts_at)` |
| Slot search: working hours for a practitioner on a weekday | `practitioner_availability (practitioner_id, weekday)` |
| Who can perform this service? / what does this practitioner offer? | `practitioner_services (service_id)`; the PK `(practitioner_id, service_id)` covers the other direction |
| Login / lookup by email | Unique partial indexes on `practitioners (business_id, email)` and `customers (business_id, email)` |
| Customer search by phone | `customers (business_id, phone)` |
| Bookable practitioners / services lists | `practitioners (business_id)` and `services (business_id)`, both `WHERE active` |
| Resolve a business from its URL | Unique partial index on `businesses (slug)` |
| Series generator: is this occurrence already there? | Unique `appointments (series_id, occurrence_date)` |
| Daily job: which open-ended series need extending? | `appointment_series (materialized_through)`, only open-ended live series |
| Payments for an appointment / customer | `payments (appointment_id)`, `payments (customer_id)` |
| Webhook lookup, retry safety | Unique `(provider, provider_payment_id)`, `(business_id, idempotency_key)`, `refunds (provider_refund_id)` |
| Refunds for a payment | `refunds (payment_id)` |
| Stuck-payment sweep | `payments (created_at) WHERE status = 'pending'` |
| History of one record / of a business | `audit_log (table_name, row_id, occurred_at)` and `(business_id, occurred_at)` |

Notes:

- **Tenant first.** Business-wide indexes lead with `business_id`. Practitioner and customer indexes don't, because their ids are already unique and the composite FKs keep them inside one tenant.
- **Not indexed on purpose.** The composite FK columns on `appointments` (`service_id`, `customer_id` pairs with `business_id`) and on `appointment_series` have no extra index beyond those above. Parent rows are soft-deleted, so FK-check scans on parent delete are rare. Add `appointments (service_id)` if you run hard deletes or "bookings per service" reports.
- **Status filters.** There is no index on `status` alone, since it has low selectivity. Status is filtered after the calendar indexes narrow by practitioner or date.
- **Write cost.** `appointments` carries six indexes plus the exclusion constraint. Fine at booking-app volume; revisit if bulk series generation gets slow.
- **Growth.** Partition `audit_log` by `occurred_at` and consider archiving old `appointments` before adding more indexes.

## Rationale

- **Multi-tenancy by `business_id`.** Every tenant-owned table carries it, so queries, row-level security and sharding are straightforward. Customers are per business (same person at two businesses = two rows), which avoids cross-tenant data leakage.
- **Every table is scoped.** `businesses` is the tenant root; all other tables, including the join/child tables `practitioner_availability` and `practitioner_services`, now carry a `NOT NULL business_id`. Every cross-table reference is a composite FK `(business_id, x_id)`, so a row can never point at another tenant's data. For defence in depth, enable Postgres row-level security with a `business_id = current_setting('app.business_id')::bigint` policy on each table (not included here).
- **Composite FKs on `appointments`.** `(business_id, practitioner_id)` etc. guarantee an appointment can't link a practitioner, service or customer from a different business. This needs the `UNIQUE (business_id, id)` constraints on the parents.
- **No double-booking in the database.** The `EXCLUDE ... gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed and no-show rows are excluded so they don't block slots. If you want buffers to block time, fold `buffer_minutes` into `ends_at` or use a separate blocked range.
- **`timestamptz` everywhere**, with the IANA timezone on `businesses`. Weekly availability uses local `time` values and is converted using that timezone, which handles DST correctly.
- **Price snapshot on the appointment.** Later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived for the same reason.
- **Money as integer cents** plus a currency code, so there are no float rounding errors.
- **`practitioner_services` join table** models many-to-many skills. `practitioner_availability` handles recurring hours; add a `practitioner_time_off` table (same shape, with timestamptz range) when you need holidays or exceptions.
- **Soft deletes on every table.** Each table has a nullable `deleted_at`; set it instead of running `DELETE`. `active` stays separate: it means "temporarily not bookable", `deleted_at` means "gone". Queries must filter `deleted_at IS NULL` (consider a view per table, or RLS, so it can't be forgotten). Soft delete doesn't cascade: deleting a practitioner or customer leaves child rows live, so the app must decide what to do with them (e.g. cancel future appointments). The existing `ON DELETE CASCADE` FKs now only fire on a real hard delete.
- **Uniqueness ignores deleted rows.** Slug, practitioner/customer email are now partial unique indexes `WHERE deleted_at IS NULL`, so a deleted record doesn't block reuse. The double-booking exclusion constraint also skips soft-deleted appointments. Other unique keys (idempotency keys, provider ids) stay global on purpose, since deleted money rows must still prevent duplicate charges.
- **Audit log.** One `audit_log` table, filled by a single trigger function attached to every table, so it captures changes from any code path. Each row stores table, row id, action (`insert`, `update`, `soft_delete`, `restore`, `delete`), full old and new row as `jsonb`, and the tenant. The trigger tells soft delete and restore apart by watching `deleted_at`, and skips no-op updates.
- **Who did it.** The trigger reads `app.actor_id` and `app.request_id` from session settings. The app must run `SET LOCAL app.actor_id = '...'` at the start of each transaction, or `actor_id` will be null.
- **Audit log is append-only** (a trigger rejects update and delete) but that isn't tamper-proof against a superuser. Revoke write access from the app role, and plan retention/partitioning by `occurred_at` as it grows. Because it stores full rows, it holds customer PII, so deletion/erasure requests need a policy.
- **`citext` emails** give case-insensitive uniqueness without lowercasing in application code.
- **Identity bigints** over UUIDs for compactness and index locality. Switch to UUIDs if IDs are exposed publicly and enumeration is a concern.
- **Deposits.** A service sets `deposit_cents` (0 = none), copied onto the appointment at booking like the price. A `payments` row records each charge attempt; the deposit is paid when a `succeeded` payment exists. Amounts can't exceed the price (`CHECK`), and payments carry the same composite business FKs.
- **Refunds in their own table.** Each refund references a payment, so partial and multiple refunds are possible and every one has its own provider id and timestamp. `payments.status` moves to `refunded` / `partially_refunded` as refunds succeed. Money rows are never deleted or edited in place beyond status.
- **Idempotency keys and provider ids are unique**, so retries and duplicate webhooks can't double-charge or double-refund.
- **Refund cap is not a constraint.** "Sum of succeeded/pending refunds ≤ payment amount" must be enforced in the app by locking the payment row (`SELECT ... FOR UPDATE`) before inserting a refund. A trigger can enforce it in the DB if you prefer.
- **Cancellation policy is app logic.** Cancelling an appointment doesn't auto-refund; the app decides full, partial or no refund (e.g. by notice period) and creates the refund row.
- **Recurring appointments = a rule plus real rows.** `appointment_series` stores the rule (daily/weekly/monthly, every N, optional weekdays, end by date or count, or open-ended). The app expands it into ordinary `appointments` rows linked by `series_id`. Because occurrences are real rows, the double-booking constraint, payments, refunds, reminders and audit all work unchanged.
- **Rolling horizon for open-ended series.** `materialized_through` records how far ahead rows exist; a daily job extends it (e.g. 6 months out). The unique index on `(series_id, occurrence_date)` makes re-running that job safe.
- **Local-time rule, DST-safe.** `starts_on` and `start_time` are in the business timezone and converted per occurrence, so a 9:00 weekly slot stays at 9:00 across DST. Duration and price come from the service at generation time, snapshotted like any appointment.
- **Editing one vs. all.** `occurrence_date` is the slot the rule generated and doesn't change when one occurrence is moved; `is_exception` flags it so "edit all future" skips it. Cancelling one occurrence just cancels that row. "This and following" = set `until_date` on the old series and start a new one. Deleting a series is a soft delete and, as elsewhere, doesn't cascade to its appointments; the app should cancel the future ones.
- **Conflicts.** If an occurrence collides with another booking, the exclusion constraint rejects that row; the generator should skip it and report it rather than fail the series. Deposits are per appointment, so the app decides whether a series takes one deposit or one per occurrence.
- **Monthly rule** repeats on the day-of-month of `starts_on`; short months (the 31st) need a policy (skip or clamp to last day) in the generator.
- **Not included yet** (add as needed): reminders/notifications, a separate `users`/auth table (practitioners and customers can link to it later), multi-location businesses.

## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, plus availability and staff-service join tables.
2. Added payments (deposits) and refunds.
3. Added customer tagging (`tags`, `customer_tags`). **Removed in step 7.**
4. Made every table scoped to a business (multi-tenant).
5. Renamed staff to practitioners everywhere.
6. Added soft deletes on every table and an `audit_log`.
7. Dropped the tagging system (reverts step 3).
8. Added recurring appointments (`appointment_series`).
9. Added the Indexes section and the missing indexes.
