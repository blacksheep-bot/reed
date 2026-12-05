# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a `business`. Tables: `businesses`, `practitioners`, `services`, `practitioner_services` (join), `practitioner_working_hours`, `practitioner_time_off`, `customers`, `appointment_series`, `appointments`, `payments`, plus `audit_log`. Every table has a `deleted_at` column (soft delete), and every change is recorded in `audit_log`.

## Extensions and types

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails/slugs

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',        -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                         -- soft delete: NULL = live
);

CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id),
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  deposit_cents    integer NOT NULL DEFAULT 0,       -- deposit required to book
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents BETWEEN 0 AND price_cents)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,   -- re-adding a removed link = UPDATE ... SET deleted_at = NULL
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Recurring weekly hours, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off absences (holidays, sick days)
CREATE TABLE practitioner_time_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  during      tstzrange NOT NULL,
  reason      text,
  deleted_at  timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
```

## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows, one per occurrence, linked by `series_id`. Occurrences are real rows so the no-double-booking constraint, payments, status and reminders all work unchanged. Each one can be moved, cancelled or deleted on its own.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  customer_id     uuid NOT NULL,
  freq            recurrence_freq NOT NULL,
  interval_count  smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays        smallint[],                 -- weekly only; 0 = Sunday, e.g. '{1,3}' = Mon + Wed
  first_date      date NOT NULL,              -- local date (business timezone) of the first occurrence
  start_time      time NOT NULL,              -- local wall-clock start, so DST shifts are handled
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  until_date      date,                       -- last possible local date (inclusive)...
  max_count       integer CHECK (max_count > 0),  -- ...or a number of occurrences; at most one of the two
  generated_through date,                     -- occurrences exist up to this local date
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  CHECK (until_date IS NULL OR max_count IS NULL),
  CHECK (until_date IS NULL OR until_date >= first_date),
  CHECK ((freq = 'weekly') = (weekdays IS NOT NULL AND cardinality(weekdays) > 0)),
  CHECK (weekdays IS NULL OR weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])
);

CREATE INDEX appointment_series_customer_idx ON appointment_series (customer_id);
```

Occurrences are created by a function. It skips dates that already have a row, including cancelled, moved or deleted ones, so running it again never brings back an occurrence someone removed. It also skips dates that clash with another booking, and returns every date with whether it was created.

```sql
-- Materialise occurrences up to a local date (call at creation, then from a daily job)
CREATE FUNCTION generate_series_occurrences(p_series uuid, p_through date)
RETURNS TABLE (occurrence_date date, created boolean) LANGUAGE plpgsql AS $$
DECLARE
  s appointment_series%ROWTYPE;
  b businesses%ROWTYPE;
  v services%ROWTYPE;
  d date;
  n integer := 0;          -- occurrences in the rule so far (counts skipped ones too)
  period integer;
  ok boolean;
  rows integer;
  st timestamptz;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'series % not found', p_series; END IF;
  SELECT * INTO b FROM businesses WHERE id = s.business_id;
  SELECT * INTO v FROM services   WHERE id = s.service_id;
  p_through := LEAST(p_through, COALESCE(s.until_date, p_through));

  FOR d IN SELECT g::date FROM generate_series(s.first_date, p_through, interval '1 day') g LOOP
    ok := CASE s.freq
      WHEN 'daily'   THEN (d - s.first_date) % s.interval_count = 0
      WHEN 'weekly'  THEN extract(dow FROM d)::smallint = ANY (s.weekdays)
                          AND (((d - extract(dow FROM d)::int) - (s.first_date - extract(dow FROM s.first_date)::int)) / 7) % s.interval_count = 0   -- weeks start on Sunday
      WHEN 'monthly' THEN extract(day FROM d) = extract(day FROM s.first_date)   -- months without that day are skipped
                          AND ((extract(year FROM d) - extract(year FROM s.first_date)) * 12
                               + extract(month FROM d) - extract(month FROM s.first_date)) % s.interval_count = 0
    END;
    CONTINUE WHEN NOT ok;
    n := n + 1;
    EXIT WHEN s.max_count IS NOT NULL AND n > s.max_count;

    st := (d + s.start_time) AT TIME ZONE b.timezone;
    INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id, starts_at, ends_at,
                              status, price_cents, deposit_cents, currency, notes, series_id, occurrence_date)
    VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id, st,
            st + make_interval(mins => s.duration_minutes),
            'confirmed', v.price_cents, v.deposit_cents, v.currency, s.notes, s.id, d)
    ON CONFLICT DO NOTHING;                  -- existing occurrence, or a clash with another booking
    GET DIAGNOSTICS rows = ROW_COUNT;
    occurrence_date := d; created := rows = 1;
    RETURN NEXT;
  END LOOP;

  UPDATE appointment_series SET generated_through = GREATEST(COALESCE(generated_through, p_through), p_through)
   WHERE id = s.id;
END $$;
```

Usage:

```sql
-- every Mon and Wed at 09:00 local for 8 weeks, generated for the next 3 months
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
                                freq, weekdays, first_date, start_time, duration_minutes, until_date)
VALUES ($1, $2, $3, $4, 'weekly', '{1,3}', '2026-12-07', '09:00', 60, '2027-01-31')
RETURNING id;

SELECT * FROM generate_series_occurrences($series_id, current_date + 90);
-- rows with created = false were already there or clash with another booking: show them to the user

-- cancel one occurrence: just cancel (or soft-delete) that appointment
UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1;

-- cancel this and all later occurrences, and stop the series
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE series_id = $1 AND starts_at >= $2 AND status IN ('pending', 'confirmed');
UPDATE appointment_series SET until_date = ($2::timestamptz AT TIME ZONE $3)::date - 1 WHERE id = $1;
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  series_id    uuid,   -- set when this is an occurrence of a recurring series
  occurrence_date date, -- the local date the rule produced; stays put if the appointment is moved
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,  -- soft delete (distinct from status = 'cancelled')

  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  UNIQUE (series_id, occurrence_date),  -- one row per occurrence, even if cancelled/deleted: regeneration is idempotent

  UNIQUE (business_id, id),  -- target for tenant-safe FKs from payments

  -- tenant-safe foreign keys: all referenced rows must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
CREATE INDEX practitioner_time_off_idx              ON practitioner_time_off USING gist (practitioner_id, during);
```

## Payments (deposits and refunds)

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               payment_kind NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  refunds_payment_id uuid,                                       -- set only on refunds
  provider           text NOT NULL,                              -- e.g. 'stripe'
  provider_ref       text,                                       -- charge / refund id at the provider
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, appointment_id)     REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_ref)                                -- idempotent webhooks
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refunds_idx     ON payments (refunds_payment_id);

-- A refund must target a succeeded deposit on the same appointment and
-- may not push total refunds (pending + succeeded) above the deposit.
CREATE FUNCTION check_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dep payments%ROWTYPE; refunded integer;
BEGIN
  IF NEW.kind <> 'refund' THEN RETURN NEW; END IF;
  SELECT * INTO dep FROM payments WHERE id = NEW.refunds_payment_id FOR UPDATE;
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded' OR dep.deleted_at IS NOT NULL
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must target a succeeded deposit on the same appointment';
  END IF;
  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE refunds_payment_id = dep.id AND status <> 'failed'
        AND deleted_at IS NULL AND id <> NEW.id;
  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds deposit';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund();
```

## Indexes

The indexes below are grouped by the query they serve. Most are defined next to their tables above. The ones marked **new** fill gaps and are defined here. All queries filter on `business_id` or a tenant-scoped parent id, as noted in the rationale.

| Query pattern | Index |
|---|---|
| Calendar view: a business's appointments in a date range | `appointments_business_start_idx (business_id, starts_at)` |
| One practitioner's day or week, and availability lookups | `appointments_practitioner_start_idx (practitioner_id, starts_at)` |
| Overlap check when booking | the `EXCLUDE USING gist` constraint's own index |
| A customer's history, newest first | `appointments_customer_idx (customer_id, starts_at DESC)` |
| Upcoming reminders and confirmations | **new** `appointments_upcoming_idx` (partial, live pending/confirmed only) |
| All occurrences of a series | the `UNIQUE (series_id, occurrence_date)` index |
| Daily job: series that need more occurrences | **new** `appointment_series_open_idx` (partial, live series) |
| Time off overlapping a slot | `practitioner_time_off_idx` (gist on `practitioner_id, during`) |
| A practitioner's working hours for a weekday | **new** `working_hours_lookup_idx (practitioner_id, weekday)` |
| Who can perform a service | **new** `practitioner_services_service_idx (service_id)`. The primary key already covers the reverse lookup. |
| Public booking page by slug, login by email, customer lookup by email | the partial unique indexes on live `slug` and `email` |
| Payments for an appointment, and refunds for a deposit | `payments_appointment_idx`, `payments_refunds_idx` |
| Webhook idempotency | `UNIQUE (provider, provider_ref)` |
| History of one record, and recent activity per business | `audit_log_record_idx`, `audit_log_business_idx` |

```sql
-- New indexes
CREATE INDEX appointments_upcoming_idx ON appointments (business_id, starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

CREATE INDEX appointment_series_open_idx ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND until_date IS NULL AND max_count IS NULL;  -- open-ended series only

CREATE INDEX working_hours_lookup_idx ON practitioner_working_hours (practitioner_id, weekday)
  WHERE deleted_at IS NULL;

CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id)
  WHERE deleted_at IS NULL;
```

Notes:
- The exclusion constraint doubles as the practitioner-and-time index. Don't add another gist index on the same columns.
- Foreign keys don't create indexes in Postgres. The composite FKs to `(business_id, id)` are served by the parents' unique keys, but the child side is only indexed where listed above. Add one if you start deleting parents often.
- The `appointment_series_open_idx` predicate only fits open-ended series. Series with `until_date` or `max_count` also need extending until they end, so the daily job should drop the open-ended condition if you want it to cover those too.
- These index definitions have not been run against Postgres.

## Soft deletes

Every table above has `deleted_at timestamptz` (NULL = live). Rows are never removed by the app; "delete" means setting `deleted_at`.

```sql
-- delete / restore (the audit trigger records these as 'soft_delete' / 'restore')
UPDATE customers SET deleted_at = now()  WHERE business_id = $1 AND id = $2;
UPDATE customers SET deleted_at = NULL   WHERE business_id = $1 AND id = $2;

-- every read filters on live rows
SELECT * FROM customers WHERE business_id = $1 AND deleted_at IS NULL;
```

What changes because of soft deletes:

- **Unique rules are partial.** Slugs and emails are unique only among live rows (`... WHERE deleted_at IS NULL`), so a deleted customer's email can be reused. The `(business_id, id)` keys that composite FKs point at stay as full unique constraints, because FKs can't target partial indexes.
- **No double-booking** ignores soft-deleted appointments (`deleted_at IS NULL` added to the exclusion constraint's `WHERE`).
- **Refunds** can't target a soft-deleted deposit, and soft-deleted refunds don't count against the deposit's cap.
- **Join rows** (`practitioner_services`) keep their primary keys, so re-adding a removed link is an update that clears `deleted_at`, not an insert.
- **Nothing cascades.** `ON DELETE CASCADE` only fires on a real `DELETE`. Soft-deleting a customer does not hide their appointments; the app must delete or filter children itself.
- **Series**: soft-deleting an `appointment_series` stops `generate_series_occurrences` from adding more, but existing occurrences stay until cancelled or deleted themselves.

## Audit log

One append-only table, filled by a single generic trigger attached to every table, so it covers changes made by the app, scripts and manual SQL alike.

```sql
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id uuid,                -- tenant of the changed row (NULL only if the row has none)
  table_name  text NOT NULL,
  record_id   text NOT NULL,       -- id, or 'a:b' composite for join tables
  action      text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data    jsonb,               -- full row before (update/soft_delete/restore/delete)
  new_data    jsonb,               -- full row after  (insert/update/soft_delete/restore)
  actor       text,                -- who did it, from app.actor (see below)
  db_user     text NOT NULL DEFAULT current_user,
  txid        bigint NOT NULL DEFAULT txid_current()
);

CREATE INDEX audit_log_record_idx   ON audit_log (table_name, record_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, occurred_at DESC);

-- Generic trigger. Pass the primary-key columns as arguments when the key isn't `id`.
CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
  keys text[] := CASE WHEN TG_NARGS = 0 THEN ARRAY['id'] ELSE TG_ARGV END;
BEGIN
  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;   -- ignore no-op updates
  act := CASE
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
    ELSE lower(TG_OP) END;
  INSERT INTO audit_log (business_id, table_name, record_id, action, old_data, new_data, actor)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (SELECT string_agg(r->>k, ':' ORDER BY ord) FROM unnest(keys) WITH ORDINALITY AS u(k, ord)),
    act, o, n,
    NULLIF(current_setting('app.actor', true), '')
  );
  RETURN NULL;   -- AFTER trigger: return value ignored
END $$;

-- Attach to every table
CREATE TRIGGER businesses_audit                  AFTER INSERT OR UPDATE OR DELETE ON businesses                  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioners_audit               AFTER INSERT OR UPDATE OR DELETE ON practitioners               FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER services_audit                    AFTER INSERT OR UPDATE OR DELETE ON services                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER customers_audit                   AFTER INSERT OR UPDATE OR DELETE ON customers                   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_working_hours_audit  AFTER INSERT OR UPDATE OR DELETE ON practitioner_working_hours  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_time_off_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_time_off       FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER appointment_series_audit              AFTER INSERT OR UPDATE OR DELETE ON appointment_series          FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER appointments_audit                AFTER INSERT OR UPDATE OR DELETE ON appointments                FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER payments_audit                    AFTER INSERT OR UPDATE OR DELETE ON payments                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_services_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_services       FOR EACH ROW EXECUTE FUNCTION audit_row('practitioner_id', 'service_id');

-- The log itself can't be edited or deleted, even by the app's database user
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

Set the actor once per transaction, then read the history:

```sql
-- at the start of each request's transaction (is_local = true)
SELECT set_config('app.actor', 'practitioner:6f1c…', true);

-- history of one appointment
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log
WHERE table_name = 'appointments' AND record_id = $1
ORDER BY id;

-- everything deleted in a business in the last day
SELECT * FROM audit_log
WHERE business_id = $1 AND action IN ('soft_delete', 'delete') AND occurred_at > now() - interval '1 day';
```

## Rationale

- **Tenancy**: every table carries `business_id` (`businesses` itself is the tenant root). Each parent has a `(business_id, id)` unique key and every child uses a composite FK to it, so no row can reference another business's practitioner, service, customer, appointment or payment (including a refund pointing at its deposit). Queries should always filter on `business_id`.
- **No double-booking in the database**: the `EXCLUDE ... gist` constraint on `(practitioner_id, tstzrange)` makes overlaps impossible even under concurrent inserts. Cancelled, completed and no-show rows are excluded so slots free up.
- **Time**: all instants are `timestamptz` (UTC). Recurring working hours are plain `time` plus weekday, interpreted in `businesses.timezone`, which keeps DST correct.
- **Price snapshot**: `appointments.price_cents` copies the service price so later price edits don't rewrite history. `ends_at` is stored (start + duration) for the same reason, and it is what the exclusion constraint uses.
- **Money** is integer cents plus a currency code, never floats.
- **UUID keys** avoid exposing sequential IDs in public booking URLs.
- **Customers per business**: the same person booking at two businesses is two rows. This keeps data isolated. Add a global `users` table later if you need logins.
- **Deletes**: every table is soft-deleted via `deleted_at` (see Soft deletes); `is_active` remains as a separate "hidden but not deleted" flag on practitioners and services. No `ON DELETE CASCADE` on appointments.
- **Payments** are an append-only ledger: a deposit is a `payments` row, a refund is another row pointing at the deposit. Rows are meant to be inserted and status-updated, not edited or deleted; `deleted_at` exists for corrections, and the audit log records any such change. Balance = sum of succeeded deposits minus succeeded refunds.
- **Refund limit** is enforced by a trigger that locks the deposit row, so concurrent refunds can't exceed it.
- **Audit log**: one trigger function on every table writes before/after row images to an append-only `audit_log`, so it catches changes from any client. Soft deletes and restores get their own action names. Actor comes from the `app.actor` setting you set per transaction.
- **Recurring appointments** are a rule (`appointment_series`) plus materialised `appointments` rows. Materialising keeps the exclusion constraint, payments and per-occurrence edits working with no special cases. Times are generated from local date + wall-clock time in the business timezone, so 09:00 stays 09:00 across DST. `UNIQUE (series_id, occurrence_date)` makes generation idempotent and stops cancelled or deleted occurrences from reappearing. Open-ended series are only generated up to a horizon, so run the function from a daily job. Monthly rules on the 29th–31st skip months without that day.
- **Not covered yet**: reminders, practitioner logins, editing a whole series in one go (changing time or practitioner means cancelling the future occurrences and creating a new series).

## Changelog

- Base schema: businesses, staff, services, customers, appointments, with a no-double-booking constraint.
- Payments: deposits and refunds as a ledger.
- Customer tagging was added, then **removed again**. It is not part of the design.
- Multi-tenant: every table scoped to a business with composite foreign keys.
- Renamed `staff` to `practitioners` everywhere.
- Soft deletes on every table, plus an append-only audit log.
- Recurring appointments (series plus generated occurrences).
- Indexes section covering the main query patterns.
