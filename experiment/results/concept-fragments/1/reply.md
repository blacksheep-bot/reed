# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for practitioners, services, customers and appointments. Requires Postgres 13+ with the `citext` and `btree_gist` extensions.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,                  -- unique among live rows, see index below
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE practitioners (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  role        text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)
);

-- Uniqueness only among live rows, so a deleted slug or email can be reused
CREATE UNIQUE INDEX businesses_slug_live_idx ON businesses (slug) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX customers_email_live_idx ON customers (business_id, email) WHERE deleted_at IS NULL;  -- NULL emails allowed repeatedly
```

## Supporting tables (who does what, and when)

```sql
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,                      -- to re-add a removed pair, clear this instead of inserting
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                    -- local to businesses.timezone
  end_time    time NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id      uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                     -- target for payments FK
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
```

## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows, one per occurrence, generated ahead of time. Because every occurrence is a real row, the double-booking constraint, payments, reminders and per-visit edits all work unchanged.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id          uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id      uuid NOT NULL,
  service_id           uuid NOT NULL,
  customer_id          uuid NOT NULL,
  frequency            recurrence_freq NOT NULL,
  interval_n           integer NOT NULL DEFAULT 1 CHECK (interval_n > 0),  -- every N days/weeks/months
  weekdays             smallint[],                   -- weekly only, 0 = Sunday; NULL = weekday of start_date
  start_date           date NOT NULL,                -- first occurrence, local date
  start_time           time NOT NULL,                -- local to timezone, so DST shifts are handled
  timezone             text NOT NULL,                -- copied from businesses.timezone at creation
  duration_minutes     integer NOT NULL CHECK (duration_minutes > 0),
  until_date           date,                         -- last possible date, inclusive
  occurrence_count     integer CHECK (occurrence_count > 0),
  price_cents          integer NOT NULL CHECK (price_cents >= 0),  -- per occurrence
  currency             char(3) NOT NULL,
  notes                text,
  materialized_through date,                         -- occurrences exist up to this date
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz,
  CHECK (until_date IS NULL OR occurrence_count IS NULL),   -- one end condition, or neither (open-ended)
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly' AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

-- Dates that could not be booked because the practitioner was already busy
CREATE TABLE series_conflicts (
  series_id       uuid NOT NULL,
  business_id     uuid NOT NULL,
  occurrence_date date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (series_id, occurrence_date),
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id) ON DELETE CASCADE
);

ALTER TABLE appointments
  ADD COLUMN series_id       uuid,
  ADD COLUMN occurrence_date date,                   -- the rule's local date, kept even if the visit is moved
  ADD FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  ADD CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence, so regenerating is idempotent and a cancelled visit is not recreated
CREATE UNIQUE INDEX appointments_series_occurrence_idx
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;

CREATE INDEX appointment_series_open_idx ON appointment_series (materialized_through)
  WHERE deleted_at IS NULL;

-- Create occurrences up to p_through (inclusive). Returns how many were booked.
CREATE FUNCTION materialize_series(p_series uuid, p_through date) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s       appointment_series%ROWTYPE;
  d       date;
  from_d  date;
  last_d  date;
  made    integer := 0;
  n       integer;
  hit     boolean;
  st      timestamptz;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  from_d := GREATEST(s.start_date, COALESCE(s.materialized_through + 1, s.start_date));
  last_d := LEAST(p_through, COALESCE(s.until_date, p_through));

  -- occurrences generated so far (booked or skipped), for the count limit
  SELECT (SELECT count(*) FROM appointments     WHERE series_id = s.id)
       + (SELECT count(*) FROM series_conflicts WHERE series_id = s.id) INTO n;

  FOR d IN SELECT g::date FROM generate_series(from_d, last_d, interval '1 day') g LOOP
    EXIT WHEN s.occurrence_count IS NOT NULL AND n >= s.occurrence_count;

    hit := CASE s.frequency
      WHEN 'daily'   THEN (d - s.start_date) % s.interval_n = 0
      WHEN 'weekly'  THEN ((d - date_trunc('week', s.start_date)::date) / 7) % s.interval_n = 0
                          AND extract(dow FROM d)::smallint
                              = ANY (COALESCE(s.weekdays, ARRAY[extract(dow FROM s.start_date)::smallint]))
      WHEN 'monthly' THEN extract(day FROM d) = extract(day FROM s.start_date)   -- day 31 skips short months
                          AND ((extract(year FROM d) - extract(year FROM s.start_date)) * 12
                               + extract(month FROM d) - extract(month FROM s.start_date)) % s.interval_n = 0
    END CASE;
    CONTINUE WHEN NOT hit;

    n := n + 1;
    st := (d + s.start_time) AT TIME ZONE s.timezone;
    BEGIN
      INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                                starts_at, ends_at, price_cents, currency, notes, series_id, occurrence_date)
      VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id,
              st, st + make_interval(mins => s.duration_minutes),
              s.price_cents, s.currency, s.notes, s.id, d);
      made := made + 1;
    EXCEPTION WHEN exclusion_violation THEN        -- practitioner already busy: record and move on
      INSERT INTO series_conflicts (series_id, business_id, occurrence_date)
      VALUES (s.id, s.business_id, d) ON CONFLICT DO NOTHING;
    END;
  END LOOP;

  UPDATE appointment_series SET materialized_through = last_d, updated_at = now() WHERE id = s.id;
  RETURN made;
END $$;
```

Usage:

```sql
-- Book "every Tuesday and Thursday at 09:00 for 10 sessions", generated 90 days ahead
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id, frequency, weekdays,
  start_date, start_time, timezone, duration_minutes, occurrence_count, price_cents, currency)
SELECT $1, $2, sv.id, $4, 'weekly', '{2,4}', DATE '2026-12-08', TIME '09:00', b.timezone,
       sv.duration_minutes, 10, sv.price_cents, sv.currency
FROM services sv JOIN businesses b ON b.id = sv.business_id
WHERE sv.business_id = $1 AND sv.id = $3
RETURNING id;

SELECT materialize_series(:series_id, current_date + 90);

-- Nightly job: extend every open series
SELECT materialize_series(id, current_date + 90)
FROM appointment_series
WHERE deleted_at IS NULL
  AND (until_date IS NULL OR until_date > materialized_through OR materialized_through IS NULL)
  AND COALESCE(materialized_through, start_date - 1) < current_date + 90;

-- Change or cancel ONE visit: edit or cancel that appointments row as usual.
-- Cancel the whole series from now on:
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
WHERE series_id = :series_id AND starts_at > now() AND status IN ('pending', 'confirmed');
UPDATE appointment_series SET until_date = current_date WHERE id = :series_id;
```

How edits work:

1. **One visit:** change that row. `occurrence_date` keeps the original date, so the generator won't recreate it.
2. **This and all following:** set `until_date` on the old series to the day before, cancel its future rows, and create a new series from the change date.
3. **Conflicts:** a clashing date is skipped and listed in `series_conflicts`. Show these to staff to reschedule by hand.
4. **Local times:** generated from local time and the business time zone, so a 09:00 slot stays at 09:00 across DST changes.
5. **Deposits:** payments attach to individual occurrences, since each is a real appointment. Whether to charge once or per visit is app logic.

## Payments (deposits and refunds)

One ledger table: every money movement is a row. A deposit is a `payment`, a refund is a `refund` that points at the payment it reverses. Rows are never updated to change amounts, so the history stays auditable.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

-- Deposit policy per service (0 = no deposit required)
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
    CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               payment_kind   NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer  NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)  NOT NULL,
  refund_of          uuid,                       -- set only when kind = 'refund'
  provider           text NOT NULL,              -- e.g. 'stripe'
  provider_ref       text,                       -- charge / refund id at the provider
  idempotency_key    text NOT NULL,              -- protects against double-submits and webhook retries
  failure_reason     text,
  reason             text,                       -- why refunded, free text
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,                -- hides the row only; money maths still counts it
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, refund_of)      REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- Block refunding more than was paid (counts pending refunds too, so concurrent requests can't over-refund)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig payments%ROWTYPE;
  refunded bigint;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  -- lock the original payment row to serialize concurrent refunds
  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' THEN
    RAISE EXCEPTION 'can only refund a succeeded payment';
  END IF;
  IF orig.currency <> NEW.currency OR orig.appointment_id <> NEW.appointment_id THEN
    RAISE EXCEPTION 'refund must match payment currency and appointment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds original payment';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net paid per appointment (succeeded rows only)
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.business_id = a.business_id AND p.appointment_id = a.id AND p.status = 'succeeded'
GROUP BY a.business_id, a.id, a.price_cents;
```

Typical flow:

1. **Deposit:** on booking, insert `kind='deposit'`, `status='pending'`, `amount_cents = services.deposit_cents`, with a fresh `idempotency_key`. Create the charge at the provider, then set `status='succeeded'` from the provider webhook and confirm the appointment.
2. **Refund:** insert `kind='refund'`, `refund_of = <deposit id>`, `status='pending'`. Call the provider's refund API, then mark it `succeeded` or `failed` from the webhook. Partial refunds work by inserting several refund rows, and the trigger caps their total.
3. **Cancellation policy** (full, partial or no deposit refund depending on notice) lives in application code. The schema only enforces that refunds never exceed what was paid.

## Soft deletes and audit log

Every table has a nullable `deleted_at`. To delete, set it; to restore, clear it. Unique rules that users can collide with (business slug, customer email) are partial indexes over live rows, so a deleted value can be reused. The booking overlap constraint also ignores deleted appointments.

```sql
-- Delete / restore
UPDATE customers SET deleted_at = now()  WHERE business_id = $1 AND id = $2;
UPDATE customers SET deleted_at = NULL   WHERE business_id = $1 AND id = $2;

-- Append-only change history
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  uuid,                             -- no FK on purpose: history survives a purge
  table_name   text NOT NULL,
  row_id       text,                             -- NULL for join tables without an id column
  action       text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id     uuid,                             -- from the app.actor_id setting, NULL for system/manual changes
  changed_cols text[],
  old_data     jsonb,
  new_data     jsonb,
  txid         bigint NOT NULL DEFAULT txid_current()
);

CREATE INDEX audit_log_row_idx      ON audit_log (table_name, row_id, occurred_at);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, occurred_at);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act  text;
  cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key ORDER BY key) INTO cols
    FROM jsonb_each(n) WHERE key <> 'updated_at' AND o -> key IS DISTINCT FROM value;
    IF cols IS NULL THEN RETURN NEW; END IF;     -- nothing but updated_at changed
    act := CASE WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
                ELSE 'update' END;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, changed_cols, old_data, new_data)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME, r->>'id', act,
    nullif(current_setting('app.actor_id', true), '')::uuid,
    cols, o, n);
  RETURN COALESCE(NEW, OLD);
END $$;

-- Attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','customers',
    'practitioner_services','practitioner_working_hours',
    'appointments','payments','appointment_series','series_conflicts']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- Make the log tamper-resistant
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

Set the actor once per transaction: `SELECT set_config('app.actor_id', $1, true);`.

Things to know:

1. **Reads must filter `deleted_at IS NULL`.** Easiest is a `*_live` view per table, or a default scope in your ORM.
2. **Deleting a parent does not cascade.** Soft-deleting a customer leaves their appointments and payments untouched, which is usually what you want. Soft-deleting a business or practitioner needs app code to decide what happens to the rest.
3. **Payments:** `deleted_at` only hides a row. The refund trigger and `appointment_balances` still count it, because hiding a record doesn't undo money that moved. Correct mistakes with a refund row.
4. **Re-adding a removed link** (`practitioner_services`): clear `deleted_at` on the existing row, or use `INSERT ... ON CONFLICT DO UPDATE SET deleted_at = NULL`, since their primary key still covers deleted rows.
5. **Hard deletes still work** (and are logged as `delete`), for example a GDPR purge. The audit row keeps the old data, so erase personal data there too if you must.
6. **Table owners and superusers can drop the triggers.** For real tamper resistance, also revoke `UPDATE`/`DELETE`/`TRUNCATE` on `audit_log` from the app role.

## Indexes and query patterns

Most indexes are declared next to their tables above. This section maps each common query to the index that serves it, and adds the few that were missing. Every query should filter by `business_id` (or a row id that already implies it).

| Query pattern | Index |
|---|---|
| Practitioner's calendar for a day or week | `appointments_practitioner_start_idx (practitioner_id, starts_at)` |
| Business-wide agenda for a date range | `appointments_business_start_idx (business_id, starts_at)` |
| Customer's booking history, newest first | `appointments_customer_idx (customer_id, starts_at DESC)` |
| "Is this slot free?" overlap check | The `EXCLUDE` GiST index. It only helps when the query repeats its `WHERE` (`status IN ('pending','confirmed') AND deleted_at IS NULL`). |
| Reminder job: upcoming active bookings | `appointments_upcoming_idx` (new, below) |
| Working hours for a practitioner and weekday | `practitioner_working_hours_idx` |
| Customer lookup by email (booking form, login) | `customers_email_live_idx` |
| Customer lookup by phone (front desk) | `customers_phone_live_idx` (new, below) |
| Public booking page by slug | `businesses_slug_live_idx` |
| Payments and balance for an appointment | `payments_appointment_idx`, and the refund trigger uses `payments_refund_of_idx` |
| Webhook handling and double-submit protection | `UNIQUE (provider, provider_ref)` and `UNIQUE (business_id, idempotency_key)` |
| Series generator: which series need more occurrences | `appointment_series_open_idx` |
| Occurrences of one series | `appointments_series_occurrence_idx` |
| History of one row | `audit_log_row_idx (table_name, row_id, occurred_at)` |
| Recent changes in a business | `audit_log_business_idx` |

```sql
-- Reminders and "what's next": small, because it leaves out finished and deleted rows
CREATE INDEX appointments_upcoming_idx ON appointments (starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

-- Front-desk phone search among live customers
CREATE INDEX customers_phone_live_idx ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

-- Service picker: active services per business
CREATE INDEX services_active_idx ON services (business_id, name)
  WHERE is_active AND deleted_at IS NULL;

-- Practitioners offering a service (reverse of the primary key)
CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;
```

Notes:

- Foreign keys are not indexed automatically in Postgres. The composite FKs on `appointments` are covered by the calendar indexes above, but `series_id` and `customer_id` on `payments` and `appointment_series` have no index. Add them if cascades or lookups on those columns get slow.
- Calendar queries that hide deleted rows work with the plain indexes above, because most rows are live. Only add `WHERE deleted_at IS NULL` variants if soft-deleted rows become a large share of the table.
- For name search (`ILIKE '%smith%'`), add `pg_trgm` and a GIN index on `customers (name gin_trgm_ops)`. It isn't included because it needs another extension.

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including join tables and `practitioner_working_hours`. The `appointment_balances` view exposes it too, so always filter by it. and composite FKs `(business_id, x_id)` make it impossible for an appointment to reference another tenant's practitioner, service or customer. It also gives a simple hook for row-level security.
- **UUID primary keys.** Safe to expose in URLs and APIs, with no enumeration. Swap to `bigint identity` if you prefer smaller indexes.
- **`timestamptz` for all instants, IANA timezone per business.** Store UTC, convert for display. Working hours are local `time` values, resolved against `businesses.timezone` so DST is handled correctly.
- **Overlap prevention in the database.** The `EXCLUDE` constraint with `tstzrange` stops double-booking even under concurrent requests. It ignores cancelled, completed and no-show rows, so those slots free up. If service buffers should block time, include them in `ends_at` or in the range expression.
- **Price and currency snapshot on the appointment.** Later changes to a service's price don't rewrite history. Money is integer minor units, not floats.
- **Duration is not duplicated beyond `starts_at`/`ends_at`.** `services.duration_minutes` is the default used to compute `ends_at` at booking time, and the appointment keeps its own end time.
- **`practitioner_services` join table** limits which practitioners can perform which services.
- **Customers are scoped per business**, so the same person at two businesses is two rows. This avoids cross-tenant data sharing. Add a global `users` table later if customers need a login across businesses.
- **Soft delete everywhere** (`deleted_at` on every table, see the next section). Rows are hidden, never removed, so historical appointments keep valid references. `is_active` stays as a separate "not bookable right now" flag. Appointment FKs have no cascade, which still blocks hard-deleting anyone with history.
- **Payments as an append-only ledger.** Deposits and refunds are rows in `payments`, never edited amounts. A trigger stops over-refunding, and idempotency keys plus unique provider refs make webhook retries safe.
- **Audit log is trigger-driven and append-only**, so no code path can forget to write it. It has no FK to `businesses`, so it outlives a purged tenant.
- **Recurring appointments are materialized.** A series stores the rule, and each occurrence is a normal `appointments` row. The overlap constraint, payments and single-visit edits then need no special cases, at the cost of a generator job to keep the horizon filled.
- **Not included (add as needed):** reminders and notifications, practitioner time off or blocked slots, and multiple locations.

## Changelog

1. Base schema: businesses, practitioners, services, customers, appointments, availability, rationale.
2. Payments: `payments` ledger for deposits and refunds, with a net-paid view.
3. Customer tags: `tags` and `customer_tags` tables. **No longer in the design.** They were dropped in a later rewrite and nothing in the schema refers to them now.
4. Multi-tenancy: `business_id` and composite foreign keys on every table except `businesses`.
5. Recurring appointments: `appointment_series` and `materialize_series()`.
6. Soft delete and audit: `deleted_at` columns and an `audit_log` table.
7. Indexes: query-to-index mapping plus four new indexes.
