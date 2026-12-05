# Bookings app: Postgres schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap exclusion constraint

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE TABLE services (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name              text          NOT NULL,
  description       text,
  duration_minutes  integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes    integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents       integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency          char(3)       NOT NULL DEFAULT 'USD',
  is_active         boolean       NOT NULL DEFAULT true,
  created_at        timestamptz   NOT NULL DEFAULT now(),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  UNIQUE (business_id, id)
);

-- Which practitioners can perform which services (many-to-many)
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  deleted_at   timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint   NOT NULL,
  practitioner_id    bigint   NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint     NOT NULL,
  practitioner_id   bigint      NOT NULL,
  period     tstzrange   NOT NULL,
  reason     text,
  deleted_at timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

-- Recurrence rule: "every N days/weeks/months", expanded into real appointment rows
CREATE TABLE appointment_series (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint   NOT NULL,
  practitioner_id bigint   NOT NULL,
  service_id      bigint   NOT NULL,
  customer_id     bigint   NOT NULL,
  frequency       text     NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_count  smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),   -- every N units
  by_weekday      smallint[] CHECK (by_weekday <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),  -- weekly only; 0 = Sunday
  start_time      time     NOT NULL,            -- local wall-clock time in the business's timezone
  starts_on       date     NOT NULL,            -- local date of first occurrence
  ends_on         date,                         -- last possible local date ...
  max_occurrences integer  CHECK (max_occurrences > 0),  -- ... or a count; NULL for both = open-ended
  materialized_until date,                      -- occurrences exist up to this local date
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (ends_on IS NULL OR ends_on >= starts_on),
  CHECK (frequency = 'weekly' OR by_weekday IS NULL),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  series_id    bigint,                 -- NULL = one-off appointment
  occurrence_date date,                -- the series' original local date for this slot (stays put if the visit is moved)
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text        NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  -- no double-booking a practitioner while the appointment is active
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

-- Natural-key uniqueness applies to live rows only, so a deleted slug/email can be reused
CREATE UNIQUE INDEX businesses_slug_live      ON businesses (slug)               WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX practitioners_email_live  ON practitioners (business_id, email) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX customers_email_live      ON customers (business_id, email)     WHERE deleted_at IS NULL;

CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id);
-- Deposit policy per service: fixed amount in cents (0 = no deposit)
ALTER TABLE services ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

-- Money taken from a customer (deposits now; the same table can hold balance payments later)
CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  appointment_id     bigint      NOT NULL,
  kind               text        NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit','balance')),
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  currency           char(3)     NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text        NOT NULL,          -- e.g. 'stripe'
  provider_payment_id text,                         -- processor's charge / intent id
  idempotency_key    text        NOT NULL,          -- prevents double charges on retry
  paid_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (id, amount_cents),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_payment_id),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id)
);

-- Money returned to a customer; many partial refunds per payment are allowed
CREATE TABLE refunds (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  payment_id         bigint      NOT NULL,
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  reason             text,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider_refund_id text,
  idempotency_key    text        NOT NULL,
  issued_by          bigint,                            -- NULL = automatic (e.g. cancellation policy)
  refunded_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (provider_refund_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id),
  FOREIGN KEY (business_id, issued_by)  REFERENCES practitioners(business_id, id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (business_id, created_at);
CREATE INDEX ON refunds (payment_id);
CREATE INDEX ON refunds (business_id);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
-- one row per series slot; makes re-running materialization safe
CREATE UNIQUE INDEX appointments_series_slot ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;
CREATE INDEX ON appointment_series (business_id);
CREATE INDEX ON appointment_series (practitioner_id);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period);
CREATE INDEX ON practitioner_time_off (business_id);

-- ---------------------------------------------------------------------------
-- Audit log: append-only, one row per insert / update / delete / soft-delete / restore
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id bigint      NOT NULL,   -- deliberately no FK: the log must outlive the rows it describes
  table_name  text        NOT NULL,
  record_id   text        NOT NULL,   -- primary key; composite keys joined with ','
  action      text        NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id    bigint,                 -- practitioner who acted; NULL = system / webhook / migration
  old_data    jsonb,
  new_data    jsonb
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, record_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r   jsonb := coalesce(n, o);
  act text  := lower(TG_OP);
  pk  text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NULL; END IF;                                   -- no-op update
    IF o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
    ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN act := 'restore';
    END IF;
  END IF;

  SELECT string_agg(r->>c, ',' ORDER BY i) INTO pk FROM unnest(TG_ARGV) WITH ORDINALITY AS t(c, i);

  INSERT INTO audit_log (business_id, table_name, record_id, action, actor_id, old_data, new_data)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint ELSE (r->>'business_id')::bigint END,
    TG_TABLE_NAME, pk, act,
    nullif(current_setting('app.actor_id', true), '')::bigint,           -- app runs SET LOCAL app.actor_id = '<id>' per transaction
    o, n
  );
  RETURN NULL;
END $$;

-- Attach to every table; the array holds each table's primary-key column(s)
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('businesses','id'), ('practitioners','id'), ('services','id'),
    ('practitioner_services','practitioner_id,service_id'),
    ('practitioner_working_hours','id'), ('practitioner_time_off','id'),
    ('customers','id'), ('appointment_series','id'), ('appointments','id'), ('payments','id'), ('refunds','id')
  ) AS v(tbl, pk)
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION audit_row(%s)',
      t.tbl || '_audit', t.tbl,
      (SELECT string_agg(quote_literal(c), ',') FROM unnest(string_to_array(t.pk, ',')) c));
  END LOOP;
END $$;

-- Make the log tamper-evident: no edits, no deletes, no truncate
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

(`citext` also needs `CREATE EXTENSION IF NOT EXISTS citext;`.)

## Indexes

Main query patterns and the index that serves each. Indexes marked **new** are added by the block below the table; the rest are already in the DDL above.

| Query pattern | Index |
|---|---|
| Business calendar for a day/week (`business_id`, `starts_at` range) | `appointments (business_id, starts_at)` |
| One practitioner's calendar, and the availability/conflict check | GiST index behind the `EXCLUDE` constraint on `(practitioner_id, tstzrange(starts_at, ends_at))`. It is partial (active rows only), so it can't serve lists that include cancelled visits; those use **new** `appointments (practitioner_id, starts_at)` |
| Customer's appointment history | `appointments (customer_id, starts_at)` |
| Expand/refresh a recurring series (find existing slots) | `appointments_series_slot (series_id, occurrence_date)` (unique, partial) |
| Job: which open-ended series need more rows materialized | **new** `appointment_series (materialized_until)` partial on live rows |
| Time-off overlap when computing availability | `practitioner_time_off` GiST `(practitioner_id, period)` |
| Weekly hours for a practitioner | `practitioner_working_hours (business_id, practitioner_id)` |
| Who can perform a service (reverse of the PK) | **new** `practitioner_services (service_id, practitioner_id)` |
| Look up a business by slug (public booking page) | `businesses_slug_live` (unique, partial) |
| Look up a customer/practitioner by email (login, dedupe) | `customers_email_live`, `practitioners_email_live` |
| Find a customer by phone (front desk) | **new** `customers (business_id, phone)` |
| Payments for an appointment; revenue by date | `payments (appointment_id)`, `payments (business_id, created_at)` |
| Webhook: find payment/refund by processor id or idempotency key | The unique constraints on `(provider, provider_payment_id)`, `provider_refund_id`, `(business_id, idempotency_key)` |
| Refunds for a payment | `refunds (payment_id)` |
| Audit trail for a business / for one record | `audit_log (business_id, occurred_at DESC)`, `audit_log (table_name, record_id, occurred_at DESC)` |
| Tenant-scoped listing of any table | `(business_id)` indexes on practitioners, services, customers, appointment_series, refunds, practitioner_time_off |

```sql
CREATE INDEX ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointment_series (materialized_until)
  WHERE deleted_at IS NULL AND ends_on IS NULL AND max_occurrences IS NULL;
CREATE INDEX ON practitioner_services (service_id, practitioner_id) WHERE deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
```

Notes:

- Most read queries filter `deleted_at IS NULL`. Partial indexes on live rows keep them small; the existing non-partial `(business_id)` indexes are fine at this size but can be made partial later.
- Every foreign key column that isn't the leading column of an index above (e.g. `appointments.service_id`, `appointments.series_id`) is unindexed on purpose: those are only hit by cascades or rare lookups. Add one if you start deleting or reporting by them.
- Name search (`ILIKE '%smith%'`) would need `pg_trgm` GiST/GIN on `customers.name`; not added.

## Rationale

- **Multi-tenant by `business_id`.** Every table except `businesses` (the tenant root) carries a `NOT NULL business_id`, including the join and child tables (`practitioner_services`, `practitioner_working_hours`, `practitioner_time_off`, `payments`, `refunds`). Every parent table has `UNIQUE (business_id, id)` and every cross-table foreign key is composite `(business_id, parent_id)`, so a row can't reference another business's data, even via `issued_by`.
- **Idempotency keys are unique per business**, not globally, so one tenant's key can't collide with or reveal another's. Processor ids (`provider_payment_id`, `provider_refund_id`) stay globally unique because the processor issues them.
- **Row-level security (optional hardening):** enable RLS on each table with `USING (business_id = current_setting('app.business_id')::bigint)` and set that per request, so a missing `WHERE` in app code can't leak across tenants.
- **No double-booking in the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed and no-show rows are excluded so slots free up.
- **`timestamptz` for instants, business `timezone` for rules.** Appointments are stored as absolute times. Working hours are local `time` values interpreted in the business's IANA timezone, so DST is handled correctly.
- **Price and currency snapshot on the appointment.** Later edits to a service don't rewrite history. Money is integer cents.
- **`practitioner_services` join table** lets you offer only the services each practitioner can perform.
- **Customers are per business.** The same person at two businesses is two rows, which keeps data isolated and simple. Email is unique per business but nullable (phone-only walk-ins).
- **`is_active` vs `deleted_at`.** `is_active` means "temporarily not bookable" (a practitioner on leave); `deleted_at` means "removed". Both are kept.
- **Text + CHECK instead of enums** for `status` and `role`: easier to migrate.
- **Identity bigint keys** are simple and fast. Swap in UUIDs if IDs are exposed publicly.
- **Payments and refunds are separate append-only rows.** A deposit is a `payments` row; each refund is its own `refunds` row pointing at it. Partial and repeated refunds work, and nothing is edited in place, so the audit trail stays intact. Net paid = succeeded payments minus succeeded refunds.
- **Over-refund guard.** A CHECK can't sum across rows. Enforce `sum(refunds) <= payment.amount_cents` in the refund transaction by locking the payment row (`SELECT ... FOR UPDATE`) before inserting, or with a trigger.
- **Deposit amount comes from `services.deposit_cents`**, copied into the payment when it's taken, so later price changes don't affect existing bookings.
- **Idempotency keys are unique** (per business) on both tables, so a retried request or duplicate webhook can't charge or refund twice. Processor ids are unique too.
- **Card details are never stored.** Only the processor's ids are kept (PCI scope stays with the processor).
- **Refund policy (e.g. full refund if cancelled 24h ahead) lives in app code.** It creates the `refunds` row, with `issued_by` NULL for automatic ones.
- **Soft deletes on every table except `audit_log`.** Each table has a nullable `deleted_at`; delete = set it, restore = clear it. Queries must filter `deleted_at IS NULL` (consider a `*_live` view per table, or do it in the ORM default scope). The log is excluded because it must never change.
- **Uniqueness is live-rows-only where it's a natural key.** Business slug and practitioner/customer email are partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted value can be reused. Payment/refund idempotency keys and processor ids stay fully unique, because a financial identifier should never be reused. The no-double-booking constraint ignores soft-deleted appointments.
- **Foreign keys don't know about soft deletes.** A deleted practitioner or service stays referenceable, so historical appointments and payments remain intact. Soft-deleting a parent does not cascade; do that in app code (e.g. deleting a customer also soft-deletes their future appointments). Join rows (`practitioner_services`) keep their primary key, so re-adding a removed link means clearing `deleted_at` (upsert), not inserting a second row.
- **Audit log is written by triggers, not app code**, so no code path can skip it. One generic `audit_row()` function on all 11 tables records the table, primary key, action, and the full old and new row as `jsonb`. Actions are `insert`, `update`, `soft_delete`, `restore` (detected from `deleted_at` changes) and `delete` (a real hard delete, which should be rare). No-op updates are skipped.
- **Who did it:** the app runs `SET LOCAL app.actor_id = '<practitioner id>'` at the start of each transaction. It's NULL for system actions such as payment webhooks. Customers booking online aren't practitioners, so they show as NULL; add an `actor_type` column if you want them distinguished.
- **The log is tamper-resistant, not tamper-proof.** Triggers block UPDATE, DELETE and TRUNCATE, but a superuser can drop them. Also REVOKE everything except INSERT/SELECT on `audit_log`, and `DELETE` on the other tables, from the app's DB role, so hard deletes can't happen by accident. Note the `ON DELETE CASCADE` foreign keys only matter for hard deletes (tenant offboarding, GDPR erasure), and the audit rows for those would still hold personal data, so erasure needs a deliberate procedure.
- **Cost:** full-row snapshots are simple and let you reconstruct any past state, but the table grows quickly. Partition `audit_log` by month on `occurred_at` once it's big, and archive old partitions.
- **Recurring appointments are a rule plus real rows.** `appointment_series` holds the rule (daily/weekly/monthly, every N, optional weekdays, end date or count, or open-ended). A job expands it into ordinary `appointments` rows with `series_id` set, a rolling window ahead (e.g. 90 days, tracked by `materialized_until`). So the double-booking constraint, availability queries, payments, reminders and reporting all work unchanged.
- **Wall-clock times, not fixed instants.** The rule stores a local `start_time` and `starts_on` date; each occurrence is converted with the business's timezone, so a 9:00 weekly visit stays at 9:00 across DST. `occurrence_date` records the slot's original date; the unique index on `(series_id, occurrence_date)` makes re-running the expansion idempotent (`INSERT ... ON CONFLICT DO NOTHING`).
- **Exceptions are just edits to one row.** Moving one visit changes its `starts_at` (its `occurrence_date` stays, so it isn't regenerated); cancelling one sets its status. "This and following" = set `ends_on` on the old series and create a new series. Cancelling the whole series = soft-delete it and cancel its future rows in app code.
- **Conflicts:** if an occurrence collides with another booking, the exclusion constraint rejects that row. The expansion job should insert one at a time (or with `ON CONFLICT DO NOTHING`) and report skipped dates to the user rather than failing the whole series.
- **Deposits** apply per appointment (each occurrence is its own `payments` row if you charge them); charging once per series isn't modelled.
- **Not included (add as needed):** user auth/accounts, reminders/notifications, multi-location, and a status history table (the audit log now covers appointment status changes).

## Changelog

1. Initial schema: businesses, practitioners (originally staff), services, customers, appointments, plus availability tables.
2. Payments: per-service deposit, `payments` and `refunds` tables.
3. Customer tagging (`tags`, `customer_tags`). **Removed in 7.**
4. Multi-tenant: `business_id` on every table, composite foreign keys.
5. Renamed staff to practitioners.
6. Soft deletes on all tables, plus an append-only audit log.
7. Dropped the tagging system.
8. Recurring appointments (`appointment_series`).
9. Indexes section covering the main query patterns.
