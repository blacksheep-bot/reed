# Bookings app: Postgres schema

Multi-tenant: every row belongs to a business. Every table is soft-deleted (`deleted_at timestamptz`, NULL = live) and every change is recorded in an audit log. Requires `CREATE EXTENSION IF NOT EXISTS btree_gist; CREATE EXTENSION IF NOT EXISTS citext;`

To soft-delete, run `UPDATE <table> SET deleted_at = now() WHERE ...` instead of `DELETE`. To restore, set it back to NULL. Queries must filter `deleted_at IS NULL`. Before writing, the app should run `SET LOCAL app.actor_id = '<user id>'` in the transaction, so the audit log knows who acted.

```sql
CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
-- Unique among live rows only, so a deleted slug can be reused
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
-- NULL emails allowed multiple times; a deleted customer's email can be reused
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  deleted_at      timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,
  end_time        time NOT NULL,
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TYPE recurrence_frequency AS ENUM ('daily', 'weekly', 'monthly');

-- The rule for a repeating appointment (see "Recurring appointments")
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  frequency        recurrence_frequency NOT NULL,
  interval_count   smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays         smallint[],                  -- weekly only; 0 = Sunday; NULL = weekday of start_date
  start_date       date NOT NULL,               -- first occurrence, business-local date
  start_time       time NOT NULL,               -- business-local wall-clock time
  ends_on          date,                        -- last possible date; NULL = open-ended
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),   -- snapshots, as on appointments
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  currency         char(3) NOT NULL,
  notes            text,
  generated_through date,                       -- occurrences exist up to this date
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (ends_on IS NULL OR ends_on >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly'
         AND cardinality(weekdays) > 0
         AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE TABLE appointments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  customer_id     uuid NOT NULL,
  series_id       uuid,                         -- set if generated from a recurring series
  occurrence_date date,                         -- the local date this occurrence was generated for
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          appointment_status NOT NULL DEFAULT 'pending',
  price_cents     integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency        char(3) NOT NULL,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz,
  deleted_at      timestamptz,
  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  UNIQUE (business_id, id),                     -- target for payments FK
  -- one row per series date, even after soft delete, so regenerating can't duplicate
  UNIQUE (series_id, occurrence_date),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),
  -- no double-booking a practitioner (a soft-deleted appointment frees its slot)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday) WHERE deleted_at IS NULL;
```

## Recurring appointments

A recurring booking is an `appointment_series` row (the rule, defined above) plus ordinary `appointments` rows, one per date. Because each occurrence is a real appointment, the double-booking constraint, payments, status and audit log all work on it unchanged. Cancelling or moving one visit is just an edit to that row.

Rules: `daily`, `weekly` (optionally on several `weekdays`) or `monthly` (same day of month; months without that day, such as the 31st, are skipped), every `interval_count` periods. The series ends at `ends_on`, or never if that is NULL. For "10 times", the app works out the end date.

Times are stored as local `start_date` and `start_time` and converted with the business's timezone for each date, so a 09:00 visit stays at 09:00 across DST changes.

```sql
-- Create any missing occurrences up to p_through. Returns how many were created.
-- Safe to re-run. A date whose slot is taken (or that already has a row, even a
-- cancelled or deleted one) is skipped, not overwritten.
CREATE FUNCTION generate_occurrences(p_series uuid, p_through date) RETURNS integer AS $$
DECLARE
  s       appointment_series;
  tz      text;
  d       date;
  from_d  date;
  to_d    date;
  created integer := 0;
  made    integer;
BEGIN
  SELECT * INTO s FROM appointment_series
    WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;   -- one generator at a time
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT timezone INTO tz FROM businesses WHERE id = s.business_id;
  from_d := GREATEST(s.start_date, COALESCE(s.generated_through + 1, s.start_date));
  to_d   := LEAST(p_through, COALESCE(s.ends_on, p_through));

  FOR d IN SELECT g::date FROM generate_series(from_d, to_d, interval '1 day') g LOOP
    IF CASE s.frequency
         WHEN 'daily' THEN
           (d - s.start_date) % s.interval_count = 0
         WHEN 'weekly' THEN
           extract(dow FROM d)::int = ANY (COALESCE(s.weekdays, ARRAY[extract(dow FROM s.start_date)::smallint]))
           AND ((((d - extract(dow FROM d)::int) - (s.start_date - extract(dow FROM s.start_date)::int)) / 7)
                % s.interval_count) = 0
         WHEN 'monthly' THEN
           extract(day FROM d) = extract(day FROM s.start_date)
           AND ((extract(year FROM d) * 12 + extract(month FROM d))
              - (extract(year FROM s.start_date) * 12 + extract(month FROM s.start_date)))::int
               % s.interval_count = 0
       END
    THEN
      INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                                series_id, occurrence_date, starts_at, ends_at,
                                price_cents, currency, notes)
      VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id,
              s.id, d,
              (d + s.start_time) AT TIME ZONE tz,
              (d + s.start_time) AT TIME ZONE tz + make_interval(mins => s.duration_minutes),
              s.price_cents, s.currency, s.notes)
      ON CONFLICT DO NOTHING;                  -- covers the overlap and the series/date unique key
      GET DIAGNOSTICS made = ROW_COUNT;
      created := created + made;
    END IF;
  END LOOP;

  UPDATE appointment_series SET generated_through = GREATEST(COALESCE(generated_through, to_d), to_d)
    WHERE id = s.id;
  RETURN created;
END $$ LANGUAGE plpgsql;

CREATE INDEX ON appointments (business_id, series_id, starts_at) WHERE series_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ON appointment_series (business_id, customer_id) WHERE deleted_at IS NULL;
```

Typical use:

```sql
-- Every Tuesday and Thursday at 09:00 for 8 weeks
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
    frequency, weekdays, start_date, start_time, ends_on, duration_minutes, price_cents, currency)
VALUES (:biz, :pract, :svc, :cust, 'weekly', '{2,4}', '2026-12-08', '09:00', '2027-02-02', 45, 6000, 'USD')
RETURNING id;

SELECT generate_occurrences(:series_id, current_date + 90);   -- run again nightly for open-ended series

-- Cancel the rest of a series from a date (future visits, past ones stay as history)
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE business_id = :biz AND series_id = :series_id
   AND starts_at >= :from AND status IN ('pending', 'confirmed') AND deleted_at IS NULL;
UPDATE appointment_series SET ends_on = (:from)::date - 1 WHERE id = :series_id;
```

To change "this and all following" (new time, new practitioner), end the old series as above and create a new one starting at that date.

## Payments (deposits and refunds)

```sql
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');
CREATE TYPE refund_status  AS ENUM ('pending', 'succeeded', 'failed');

-- Money in: a deposit (or any payment) against an appointment
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid NOT NULL,
  appointment_id      uuid NOT NULL,
  amount_cents        integer NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL,
  status              payment_status NOT NULL DEFAULT 'pending',
  provider            text NOT NULL,             -- e.g. 'stripe'
  provider_payment_id text,                      -- processor's charge/intent id
  idempotency_key     text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  deleted_at          timestamptz,
  -- processor ids and idempotency keys stay unique even after soft delete,
  -- so a webhook retry can't resurrect a duplicate
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id)
    REFERENCES appointments(business_id, id)
);

-- Money out: partial or full refund of one payment
CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  payment_id         uuid NOT NULL,
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  status             refund_status NOT NULL DEFAULT 'pending',
  reason             text,
  provider_refund_id text UNIQUE,
  idempotency_key    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  refunded_at        timestamptz,
  deleted_at         timestamptz,
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id)
    REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (business_id, appointment_id) WHERE deleted_at IS NULL;
CREATE INDEX ON refunds (business_id, payment_id) WHERE deleted_at IS NULL;

-- Guard: refunds can never exceed what was paid (soft-deleted refunds don't count)
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  IF NEW.status = 'failed' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT amount_cents INTO paid FROM payments
    WHERE business_id = NEW.business_id AND id = NEW.payment_id
    FOR UPDATE;                                -- serialises concurrent refunds
  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded FROM refunds
    WHERE business_id = NEW.business_id AND payment_id = NEW.payment_id
      AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;
  IF refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment amount';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_check BEFORE INSERT OR UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net amount held per live appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       COALESCE(p.paid, 0)     AS paid_cents,
       COALESCE(r.refunded, 0) AS refunded_cents,
       COALESCE(p.paid, 0) - COALESCE(r.refunded, 0) AS net_cents
FROM appointments a
LEFT JOIN (SELECT business_id, appointment_id, SUM(amount_cents) AS paid
           FROM payments WHERE status = 'succeeded' AND deleted_at IS NULL
           GROUP BY 1, 2) p
       ON p.business_id = a.business_id AND p.appointment_id = a.id
LEFT JOIN (SELECT pay.business_id, pay.appointment_id, SUM(rf.amount_cents) AS refunded
           FROM refunds rf
           JOIN payments pay ON pay.business_id = rf.business_id AND pay.id = rf.payment_id
           WHERE rf.status = 'succeeded' AND rf.deleted_at IS NULL AND pay.deleted_at IS NULL
           GROUP BY 1, 2) r
       ON r.business_id = a.business_id AND r.appointment_id = a.id
WHERE a.deleted_at IS NULL;
```

## Audit log

One append-only table, filled by a trigger on every table above. Run it after all the `CREATE TABLE` statements.

```sql
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  business_id    uuid,                          -- no FK: log outlives hard-deleted businesses
  table_name     text NOT NULL,
  row_id         text NOT NULL,                 -- PK value; composite keys joined with ':'
  action         text NOT NULL CHECK (action IN ('insert', 'update', 'soft_delete', 'restore', 'delete')),
  actor_id       text,                          -- from SET LOCAL app.actor_id
  txid           bigint NOT NULL DEFAULT txid_current(),
  changed_fields text[],                        -- updates only
  old_data       jsonb,
  new_data       jsonb
);

CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);   -- history of one row

-- Generic trigger. Optional args name the PK columns (default: 'id').
CREATE FUNCTION audit_row_change() RETURNS trigger AS $$
DECLARE
  old_j   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  new_j   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  rec     jsonb := COALESCE(new_j, old_j);
  act     text;
  changed text[];
  pk_cols text[] := CASE WHEN TG_NARGS = 0 THEN ARRAY['id'] ELSE TG_ARGV END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN
    act := 'delete';                            -- hard delete (e.g. cascade from a business)
  ELSE
    SELECT array_agg(n.key ORDER BY n.key) INTO changed
      FROM jsonb_each(new_j) AS n(key, value)
      WHERE n.value IS DISTINCT FROM (old_j -> n.key);
    IF changed IS NULL THEN RETURN NULL; END IF;   -- no-op update, nothing to log
    act := CASE
      WHEN old_j->>'deleted_at' IS NULL     AND new_j->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN old_j->>'deleted_at' IS NOT NULL AND new_j->>'deleted_at' IS NULL     THEN 'restore'
      ELSE 'update' END;
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id,
                         changed_fields, old_data, new_data)
  VALUES (
    (CASE WHEN TG_TABLE_NAME = 'businesses' THEN rec->>'id' ELSE rec->>'business_id' END)::uuid,
    TG_TABLE_NAME,
    (SELECT string_agg(rec->>c, ':' ORDER BY ord) FROM unnest(pk_cols) WITH ORDINALITY AS u(c, ord)),
    act,
    NULLIF(current_setting('app.actor_id', true), ''),
    changed, old_j, new_j
  );
  RETURN NULL;
END $$ LANGUAGE plpgsql;

-- Attach to every table with a single-column "id" key
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses', 'practitioners', 'services', 'customers',
                           'practitioner_working_hours', 'appointment_series', 'appointments',
                           'payments', 'refunds']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- The join table has a composite key
CREATE TRIGGER practitioner_services_audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('practitioner_id', 'service_id');

-- The log itself can't be edited or removed
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

## Indexes

Most indexes sit next to their tables above. This section maps each common query to the index that serves it, and adds the ones that were missing. All are partial on `deleted_at IS NULL` and lead with `business_id`, so they stay small and tenant-scoped.

| Query pattern | Index |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments (business_id, starts_at)` |
| One practitioner's calendar (new) | `appointments (business_id, practitioner_id, starts_at)` |
| Is this slot free? (booking-time conflict check) | The `EXCLUDE` constraint's gist index on `(practitioner_id, tstzrange)`. It only covers `pending`/`confirmed` rows, which is what a conflict check needs. |
| A customer's appointment history | `appointments (business_id, customer_id, starts_at DESC)` |
| Pending bookings awaiting confirmation (new) | `appointments (business_id, starts_at) WHERE status = 'pending'` |
| Occurrences of one series | `appointments (business_id, series_id, starts_at)`, and `UNIQUE (series_id, occurrence_date)` for the generator |
| A practitioner's working hours for a weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` |
| Which practitioners offer a service (new) | `practitioner_services (business_id, service_id)`. The PK already covers the reverse direction. |
| Customer lookup by email (login, dedupe) | `customers_email_live` (unique) |
| Customer lookup by phone (new) | `customers (business_id, phone)` |
| Business by slug (public booking page) | `businesses_slug_live` (unique) |
| Payments for an appointment, refunds for a payment | `payments (business_id, appointment_id)`, `refunds (business_id, payment_id)` |
| Webhook lookup by processor id, idempotent retries | `UNIQUE (provider, provider_payment_id)`, `UNIQUE (business_id, idempotency_key)` |
| Recent activity for a business, history of one row | `audit_log (business_id, occurred_at DESC)`, `audit_log (table_name, row_id, occurred_at DESC)` |

```sql
CREATE INDEX ON appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (business_id, starts_at) WHERE status = 'pending' AND deleted_at IS NULL;
CREATE INDEX ON practitioner_services (business_id, service_id) WHERE deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
```

Notes:
- Lists of practitioners, services and customers per business are small, so they use the `UNIQUE (business_id, id)` indexes and need nothing extra.
- Customer search by name (`ILIKE '%ann%'`) isn't served by a btree. If you need it, add `pg_trgm` and a GIN index on `name`.
- Time-range queries should use half-open bounds (`starts_at >= $from AND starts_at < $to`) so the btree is used.
- These indexes slow writes slightly. Check `pg_stat_user_indexes` after launch and drop any that stay unused.

## Rationale

- **Tenant isolation in the schema.** `businesses` is the tenant root. Every other table carries a `NOT NULL business_id`, including the join tables (`practitioner_services`) and `practitioner_working_hours`. The `appointment_balances` view exposes it too. Composite FKs `(business_id, id)` make it impossible to link rows across businesses: you can't book another business's practitioner, service or customer, or pay against another business's appointment. The refund trigger and view joins are scoped by `business_id`, and indexes lead with it so tenant-filtered queries stay fast.
- **No double-booking by constraint.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for one practitioner at the database level. This avoids races that app-level checks miss. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are wall-clock times interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price snapshot on appointments.** Editing a service's price later doesn't rewrite history. `ends_at` is stored (start plus duration) for the same reason: changing a service's duration doesn't move past bookings.
- **`practitioner_services` join table.** Many-to-many: not every practitioner does every service.
- **Customers scoped per business.** The same person can be a customer of several businesses without cross-tenant data sharing. Email is `citext`, so uniqueness is case-insensitive.
- **UUID primary keys** are safe to expose in URLs. Small internal tables (working hours) use identity bigints.
- **Soft deletes everywhere.** Every table has a nullable `deleted_at`. `is_active` (hide from booking) and `status` (appointment lifecycle) remain separate from it (deleted = gone from the app). Hard-delete `ON DELETE CASCADE` only fires on a real `DELETE`, which should be reserved for purges such as GDPR erasure.
- **Soft-delete side effects handled in the schema.** Uniqueness on business slug and customer email is now a partial unique index over live rows, so deleted values can be reused. The double-booking constraint ignores deleted appointments, so deleting one frees its slot. The refund guard and `appointment_balances` skip deleted rows. Processor ids and idempotency keys stay globally unique, so webhook retries can't create duplicates. Secondary indexes are partial (`WHERE deleted_at IS NULL`).
- **Soft delete does not cascade.** Deleting a customer or practitioner leaves their appointments and so on live, and the app decides what to do with them. Composite FKs still point at the soft-deleted row, which is intentional: history stays joinable.
- **One generic audit log.** A single trigger function writes insert, update, soft_delete, restore and hard-delete events with before/after JSON, the changed column names and the acting user (`app.actor_id`) for all 10 tables. It lives in the database, so nothing the app, a script or a manual `psql` session does can bypass it. No-op updates are skipped. The log has no FK to `businesses`, so it survives purges, and it rejects `UPDATE`, `DELETE` and `TRUNCATE`. Audit rows hold customer data in JSON, so a GDPR erasure needs a separate, deliberate redaction procedure.
- **Payments are an append-only ledger.** Deposits live in `payments`, refunds in `refunds` (many per payment, so partial refunds work). Balances are derived, never stored. A row-locking trigger stops concurrent refunds from exceeding the amount paid. Unique idempotency keys and processor ids make webhook retries safe. Amounts are integer cents.
- **Cancelling doesn't auto-refund.** Refund policy (e.g. deposit forfeited for late cancellations) belongs in app code: it inserts a `refunds` row, and the processor webhook flips it to `succeeded`.
- **Recurrence is materialised, not computed.** The rule lives in `appointment_series`, and each date becomes a real `appointments` row. That keeps the double-booking constraint, payments and audit trail working per visit, and lets one visit be moved or cancelled without touching the rest. `UNIQUE (series_id, occurrence_date)` makes regeneration idempotent. The rule is stored as local date and time, so DST doesn't shift visits.
- **Open-ended series are generated on a rolling horizon.** Run `generate_occurrences` nightly (cron or `pg_cron`). A date that clashes with another booking is skipped silently, so the job should compare the returned count with what it expected and alert the business. There is no RRULE or count-based end, and no "except these dates" list (cancel the occurrence instead).
- **Not included (add as needed):** a trigger that blocks hard `DELETE`, cascading soft deletes, `deleted_by` columns (the audit log already records the actor), audit-log partitioning or retention, `active_*` views, time-off or exceptions table, practitioner login/users, required-deposit amounts on services, payouts/fees/disputes, reminders/notifications, multiple locations, and Row Level Security policies keyed on `business_id`.

## Changelog

- Initial schema: businesses, practitioners, services, customers, appointments, with a no-double-booking constraint.
- Added payments: deposits and refunds.
- Added customer tags, then removed them again (see below).
- Made every table tenant-scoped with `business_id`.
- Renamed staff to practitioners.
- Added soft deletes on every table and an audit log.
- Dropped the tagging system: the `tags` and `customer_tags` tables and everything that referred to them.
- Added recurring appointments.
- Added an indexes section.
