# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, practitioners, services, customers and appointments. Two small join tables (`practitioner_services`, `practitioner_hours`) are added because appointments need them to be useful, a `payments` ledger covers deposits and refunds, and `appointment_series` supports recurring appointments. Every table supports soft deletes (`deleted_at`), and an `audit_log` records every change.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  slug        citext      NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                       -- NULL = live row
);

CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                           -- target for composite FKs
);

CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;
```

## services, customers and join tables

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- 0 = no deposit required
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents <= price_cents)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text        NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- weekly recurring availability, in the business's local time
CREATE TABLE practitioner_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid     NOT NULL,
  practitioner_id    uuid     NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_hours_practitioner_idx ON practitioner_hours (business_id, practitioner_id, weekday);
```

## recurring appointments: the series

A recurring booking is one `appointment_series` row (the rule) plus ordinary `appointments` rows, one per occurrence (see the next sections). Every occurrence is a real appointment, so the double-booking constraint, payments, cancellation and the audit log all work on it unchanged. This table must be created before `appointments`.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid            NOT NULL,
  practitioner_id    uuid            NOT NULL,
  service_id         uuid            NOT NULL,
  customer_id        uuid            NOT NULL,

  -- the rule
  frequency          recurrence_freq NOT NULL,
  interval_count     integer         NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays           smallint[],     -- weekly only, 0 = Sunday; NULL = same weekday as start_date
  start_date         date            NOT NULL,   -- first occurrence, local date
  start_time         time            NOT NULL,   -- local wall-clock time, same every occurrence
  timezone           text            NOT NULL,   -- copied from businesses.timezone so a later change doesn't move bookings
  until_date         date,           -- last possible date (inclusive)...
  occurrence_count   integer         CHECK (occurrence_count > 0),  -- ...or a total count. Both NULL = open-ended
  materialized_through date,         -- occurrences exist up to here

  -- snapshots copied onto each occurrence
  duration_minutes   integer         NOT NULL CHECK (duration_minutes > 0),
  price_cents        integer         NOT NULL CHECK (price_cents >= 0),
  deposit_cents      integer         NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  currency           char(3)         NOT NULL,
  notes              text,

  created_at         timestamptz     NOT NULL DEFAULT now(),
  updated_at         timestamptz     NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  CHECK (until_date IS NULL OR occurrence_count IS NULL),        -- at most one end rule
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (deposit_cents <= price_cents),
  CHECK (weekdays IS NULL OR (frequency = 'weekly'
         AND cardinality(weekdays) > 0
         AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE INDEX appointment_series_open_idx ON appointment_series (business_id, materialized_through)
  WHERE deleted_at IS NULL AND until_date IS NULL AND occurrence_count IS NULL;
```

## appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL,
  practitioner_id     uuid        NOT NULL,
  service_id   uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer    NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  series_id    uuid,          -- set when generated from a recurring series
  occurrence_date date,       -- the series' original local date for this slot; stays put if the appointment is moved
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),

  UNIQUE (business_id, id),   -- target for payments' composite FK

  -- every reference must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),  -- skipped when series_id is NULL

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_service_idx        ON appointments (service_id);

-- one live appointment per series date (makes regenerating a series safe)
CREATE UNIQUE INDEX appointments_series_occurrence_live
  ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL;
```

## recurring appointments: generating and editing occurrences

`materialize_series` turns the rule into appointment rows up to a date. Call it when the series is created (for example 12 weeks ahead) and from a daily job for open-ended series.

```sql
CREATE FUNCTION materialize_series(p_series_id uuid, p_through date) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s appointment_series%ROWTYPE;
  n integer;
BEGIN
  SELECT * INTO s FROM appointment_series
  WHERE id = p_series_id AND deleted_at IS NULL FOR UPDATE;   -- one generator at a time
  IF NOT FOUND THEN
    RAISE EXCEPTION 'series % not found', p_series_id;
  END IF;

  WITH hits AS (
    SELECT s.start_date + i AS d
    FROM generate_series(0, LEAST(p_through, COALESCE(s.until_date, p_through)) - s.start_date) AS i
    WHERE CASE s.frequency
      WHEN 'daily' THEN i % s.interval_count = 0
      WHEN 'weekly' THEN
        EXTRACT(dow FROM s.start_date + i)::smallint
          = ANY (COALESCE(s.weekdays, ARRAY[EXTRACT(dow FROM s.start_date)::smallint]))
        AND ((i + EXTRACT(dow FROM s.start_date)::int) / 7) % s.interval_count = 0  -- weeks since the start week
      WHEN 'monthly' THEN                                -- same day of month; months lacking it are skipped
        EXTRACT(day FROM s.start_date + i) = EXTRACT(day FROM s.start_date)
        AND ((EXTRACT(year FROM s.start_date + i) * 12 + EXTRACT(month FROM s.start_date + i)
            - EXTRACT(year FROM s.start_date)     * 12 - EXTRACT(month FROM s.start_date))::int)
            % s.interval_count = 0
    END
  ),
  numbered AS (
    SELECT d, row_number() OVER (ORDER BY d) AS nth FROM hits
  )
  INSERT INTO appointments
    (business_id, practitioner_id, service_id, customer_id, series_id, occurrence_date,
     starts_at, ends_at, price_cents, deposit_cents, currency, notes)
  SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id, s.id, d,
         (d + s.start_time) AT TIME ZONE s.timezone,
         (d + s.start_time) AT TIME ZONE s.timezone + make_interval(mins => s.duration_minutes),
         s.price_cents, s.deposit_cents, s.currency, s.notes
  FROM numbered
  WHERE s.occurrence_count IS NULL OR nth <= s.occurrence_count
  ON CONFLICT DO NOTHING;      -- already generated, or the practitioner is busy: skip, don't fail
  GET DIAGNOSTICS n = ROW_COUNT;

  UPDATE appointment_series
  SET materialized_through = GREATEST(COALESCE(materialized_through, p_through), p_through),
      updated_at = now()
  WHERE id = s.id;
  RETURN n;
END $$;
```

```sql
-- every other Tuesday at 10:00 for 10 sessions, 12 weeks generated up front
INSERT INTO appointment_series
  (business_id, practitioner_id, service_id, customer_id, frequency, interval_count, weekdays,
   start_date, start_time, timezone, occurrence_count,
   duration_minutes, price_cents, deposit_cents, currency)
SELECT $1, $2, sv.id, $4, 'weekly', 2, ARRAY[2]::smallint[],
       DATE '2027-01-05', TIME '10:00', b.timezone, 10,
       sv.duration_minutes, sv.price_cents, sv.deposit_cents, sv.currency
FROM services sv JOIN businesses b ON b.id = sv.business_id
WHERE sv.business_id = $1 AND sv.id = $3
RETURNING id;

SELECT materialize_series($series_id, DATE '2027-03-31');
```

Editing:

- **One occurrence.** Edit that appointment. Cancel it (`status = 'cancelled'`) or move it (change `starts_at`/`ends_at`). `occurrence_date` stays put, so regenerating never recreates it.
- **This and all following.** Set `until_date` on the old series to the day before, cancel its future appointments, and create a new series from the changed date. Each series keeps a single rule, so history stays accurate.
- **Whole series.** Set `until_date` (or `deleted_at`), then cancel the remaining future `pending`/`confirmed` appointments in the same transaction. Appointments are not cancelled automatically.

Things to know:

- **Conflicts are skipped silently.** `ON CONFLICT DO NOTHING` means a clash with another booking drops that one date rather than failing the batch. Compare the returned count with the expected number, or list the dates with no appointment, to tell the customer.
- **Local time, so DST-safe.** `start_time` is wall-clock time in `timezone`, so a 10:00 appointment stays at 10:00 across a clock change. A time that doesn't exist or occurs twice on a DST night is resolved by Postgres.
- **Monthly on the 29th to 31st skips short months.** Use a weekday-based rule or a day 1 to 28 if that matters.
- **Deposits and refunds are per occurrence.** Each appointment carries its own `deposit_cents` snapshot and its own `payments` rows.
- **Not covered:** "first Monday of the month" style rules, per-occurrence price overrides, and automatic re-booking when a skipped date later frees up.

## payments (deposits and refunds)

A service can require a deposit (`services.deposit_cents`), copied onto the appointment at booking time like the price. Each money movement is one row in `payments`.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'charge', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid           NOT NULL,
  appointment_id uuid           NOT NULL,
  kind           payment_kind   NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind sets direction
  currency       char(3)        NOT NULL,
  refund_of      uuid,          -- set only on refunds: the payment being reversed
  reason         text,
  provider       text,          -- e.g. 'stripe'
  provider_ref   text,          -- provider's charge/refund id
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  deleted_at     timestamptz,

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  -- a refund must belong to the same appointment as the payment it reverses
  FOREIGN KEY (appointment_id, refund_of)   REFERENCES payments(appointment_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- refunds can't exceed the original payment (a CHECK can't see other rows)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig     payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;  -- serialises concurrent refunds

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' OR orig.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'can only refund a succeeded deposit or charge';
  END IF;
  IF orig.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund currency must match the original payment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed original payment (%)',
      refunded + NEW.amount_cents, orig.amount_cents;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- net money held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
                    AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.business_id, a.id;
```

Typical flow: create a `deposit` row as `pending`, flip it to `succeeded` from the provider webhook, and on cancellation insert a `refund` row with `refund_of` set to the deposit. Whether a cancellation refunds the deposit (for example, only if cancelled more than 24 hours ahead) is a business rule for app code, not the schema.

## soft deletes and the audit log

**Soft deletes.** Every table above has a nullable `deleted_at timestamptz`. `NULL` means live; a timestamp means deleted. To delete, `UPDATE ... SET deleted_at = now()`; to restore, set it back to `NULL`. Unique rules that should only apply to live rows (`businesses.slug`, practitioner and customer emails) are partial unique indexes `WHERE deleted_at IS NULL`, so a deleted customer's email can be reused. The double-booking constraint and `appointment_balances` also ignore deleted rows.

**Audit log.** One append-only table records every insert, update, soft delete, restore and hard delete on every table, written by triggers so no code path can skip it.

```sql
CREATE TYPE audit_action AS ENUM ('insert', 'update', 'soft_delete', 'restore', 'delete');

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz  NOT NULL DEFAULT now(),
  business_id uuid,          -- deliberately no FK: history must outlive a purged business
  table_name  text         NOT NULL,
  row_id      uuid,          -- NULL for join tables (no id column); use old_data/new_data
  action      audit_action NOT NULL,
  actor       text,          -- who did it, from the app.actor setting
  old_data    jsonb,         -- full row before (NULL on insert)
  new_data    jsonb          -- full row after  (NULL on hard delete)
);

CREATE INDEX audit_log_business_time_idx ON audit_log (business_id, occurred_at DESC);
CREATE INDEX audit_log_row_idx           ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r   jsonb := COALESCE(n, o);
  act audit_action;
BEGIN
  IF    TG_OP = 'INSERT' THEN act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN act := 'delete';
  ELSIF o = n THEN RETURN NULL;                                   -- no-op update, nothing to log
  ELSIF o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
  ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN act := 'restore';
  ELSE  act := 'update';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor, old_data, new_data)
  VALUES (
    COALESCE((r->>'business_id')::uuid,
             CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    (r->>'id')::uuid,
    act,
    current_setting('app.actor', true),
    o, n);
  RETURN NULL;
END $$;

-- hard deletes are blocked unless a purge job opts in for its own transaction
CREATE FUNCTION forbid_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses', 'practitioners', 'services', 'customers',
                           'practitioner_services', 'practitioner_hours',
                           'appointment_series', 'appointments', 'payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION forbid_hard_delete()', t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- the log itself can't be edited, deleted from or truncated
CREATE FUNCTION audit_log_readonly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;

CREATE TRIGGER audit_log_no_change   BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW       EXECUTE FUNCTION audit_log_readonly();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_readonly();
```

Usage: set the actor once per transaction, then change data as normal.

```sql
BEGIN;
SELECT set_config('app.actor', 'user:42', true);   -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE business_id = $1 AND id = $2;   -- soft delete
-- UPDATE customers SET deleted_at = NULL ...                                  -- restore
COMMIT;

-- history of one customer
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```

Things to know:

- **Soft delete does not cascade.** `ON DELETE CASCADE` only fires on a real `DELETE`, so soft-deleting a customer leaves their appointments live. The app decides what to hide or also soft-delete, and queries must filter `deleted_at IS NULL` on each table they read (a view per table is an easy way to enforce this).
- **Foreign keys still point at deleted rows.** That is intended, so history stays intact, but nothing stops a new appointment being booked for a soft-deleted customer or practitioner. Check that in app code.
- **Hard deletes are blocked.** To purge for real (for example a data-erasure request), run `SET LOCAL app.allow_hard_delete = 'on'` in the purge transaction. The purge is still audited as `delete`.
- **The audit log holds copies of personal data** (customer names, emails, phones). A real erasure request needs a plan for `audit_log` too, which the append-only trigger deliberately makes awkward. Revoke `UPDATE`, `DELETE` and `TRUNCATE` on it from the app role, since the trigger can be dropped by the table owner.
- **Writes get slower.** Each change to a row also inserts an `audit_log` row holding the full old and new row.

## indexes and query patterns

Indexes already in the sections above cover most lookups. This table maps each main query to the index that serves it, then the extra indexes to add. Every query is tenant-scoped, so `business_id` leads wherever the query starts from the business.

| Query pattern | Served by |
|---|---|
| Business calendar for a date range: `WHERE business_id = $1 AND starts_at >= $2 AND starts_at < $3 AND deleted_at IS NULL` | `appointments_business_start_idx` |
| One practitioner's day or week, any status | `appointments_practitioner_start_idx` (new) |
| Is this practitioner free? (overlap check on pending/confirmed) | the gist index behind the `EXCLUDE` constraint, when the query repeats its `WHERE status IN ('pending','confirmed') AND deleted_at IS NULL` and uses `tstzrange(starts_at, ends_at) && $range` |
| A customer's history or upcoming bookings | `appointments_customer_idx` |
| Customer lookup by email (booking form, login) | `customers_email_live` |
| Customer lookup by phone (front desk) | `customers_phone_idx` (new) |
| Customer search by name fragment | `customers_name_trgm_idx` (new) |
| Public booking page by slug | `businesses_slug_live` |
| Who can do this service? / what can this person do? | `practitioner_services` PK, plus `practitioner_services_service_idx` (new) for the reverse direction |
| Availability: a practitioner's hours for a weekday | `practitioner_hours_practitioner_idx` |
| Reminder job: bookings starting soon, across all businesses | `appointments_upcoming_idx` (new) |
| Occurrences of one series | `appointments_series_occurrence_live` |
| Daily job: open-ended series that need extending | `appointment_series_open_idx` |
| Payments for an appointment, and refunds of a payment | `payments_appointment_idx`, `payments_refund_of_idx` |
| Webhook lookup by provider reference | `UNIQUE (provider, provider_ref)` |
| History of one row, or of one business | `audit_log_row_idx`, `audit_log_business_time_idx` |

```sql
-- practitioner schedule view: all statuses, newest-first or oldest-first both work
CREATE INDEX appointments_practitioner_start_idx
  ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;

-- reminders and no-show sweeps: only rows that can still happen
CREATE INDEX appointments_upcoming_idx
  ON appointments (starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

-- front-desk phone lookup
CREATE INDEX customers_phone_idx
  ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

-- "contains" name search; needs the pg_trgm extension
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX customers_name_trgm_idx
  ON customers USING gin (name gin_trgm_ops)
  WHERE deleted_at IS NULL;
-- query: WHERE business_id = $1 AND deleted_at IS NULL AND name ILIKE '%' || $2 || '%'

-- reverse lookup: practitioners for a service (the PK starts with practitioner_id)
CREATE INDEX practitioner_services_service_idx
  ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;
```

Notes:

- **The queries must repeat the index's `WHERE`.** Postgres only uses a partial index when the query's predicate implies the index's, so keep `deleted_at IS NULL` in every query. That is also the rule from the soft-delete section.
- **The trigram index is not tenant-leading.** It narrows by name across all businesses, then filters by `business_id`. That is fine for typical sizes. If one tenant dominates, add `btree_gin` and index `(business_id, name gin_trgm_ops)`.
- **`appointments_service_idx` is there for the foreign key**, so deleting or reporting on a service doesn't scan appointments. Drop it if you never do either.
- **Each index costs writes**, and every row change is also audited. These were kept to ones tied to a named query. Check `pg_stat_user_indexes` after launch and drop any with zero scans.
- None of this has been run against a live Postgres, so confirm the plans with `EXPLAIN` on realistic data.

## Rationale

- **Tenancy via `business_id` on every table.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including the join tables (`practitioner_services`, `practitioner_hours`) and the `appointment_balances` view. Composite FKs `(business_id, x_id)` make it impossible for a row to link to a practitioner, service, customer or appointment from a different business. `payments.refund_of` is covered transitively: it must share an `appointment_id`, and that appointment is already tied to one business. Always filter by `business_id` in queries. The schema guarantees consistency, not read isolation; for that, add row-level security keyed on `business_id`.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(practitioner_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `practitioner_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **`is_active` and `deleted_at` are different things.** `is_active` hides a practitioner or service from new bookings but keeps it visible; `deleted_at` means removed. Either way history keeps its references, and appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Payments are an append-only ledger.** Deposits, balance charges and refunds are separate rows in `payments`. A refund is a row pointing at the payment it reverses, so history is not edited and partial or multiple refunds work. Soft-deleting a payment row hides it from balances and refund checks, so use it for mistaken entries only; to reverse real money, insert a refund. Amounts are always positive; `kind` gives the direction.
- **Refund limits live in a trigger.** A CHECK can't see other rows, so `check_refund_total` locks the original payment and rejects refunds that exceed it, are in another currency, or target a payment that didn't succeed.
- **Provider IDs are unique.** `UNIQUE (provider, provider_ref)` makes webhook retries idempotent: insert, and on conflict update the status.
- **Soft deletes plus an audit log.** `deleted_at` on every table, partial unique indexes so deleted rows don't block reuse of emails and slugs, and one trigger-driven `audit_log` with full before/after rows and an actor. Details, caveats and the purge path are in the soft deletes section.
- **Recurring appointments are materialized.** A rule row (`appointment_series`) plus one real `appointments` row per occurrence, rather than computing occurrences on the fly. That keeps the no-overlap constraint, payments, cancellations and audit working per occurrence, and lets one date be moved or cancelled without touching the rest. The cost is that open-ended series need a periodic job to generate further ahead.
- **Left out for now:** time off and holidays (add a `practitioner_time_off` table with a `tstzrange`), customer login/auth, tax and tips, and payouts to businesses. Use a trigger or app code for `updated_at`.

## changelog

1. Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments, plus a rationale.
2. Payments: deposits and refunds via a `payments` ledger.
3. Customer tagging (`tags`, `customer_tags`). **Dropped in a later request and not in the design now.**
4. Multi-tenancy: every table scoped to a business (fixed `practitioner_hours` and `appointment_balances`).
5. Rename `staff` to `practitioners` everywhere.
6. Soft deletes on every table, plus an audit log.
7. Tagging removed entirely ("we're not doing that").
8. Recurring appointments (`appointment_series`, materialized occurrences).
9. Indexes and query patterns section.
