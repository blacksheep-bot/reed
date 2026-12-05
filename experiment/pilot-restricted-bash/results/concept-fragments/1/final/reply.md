# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every table other than `businesses` itself (practitioners, practitioner_working_hours, services, practitioner_services, customers, appointment_series, appointments, payments) carries a non-null `business_id`, and every cross-table reference is a composite `(business_id, id)` foreign key, so tenant isolation is enforced by constraints. Every table except `audit_log` also has a nullable `deleted_at` (soft delete; `NULL` = live), and every change is recorded in `audit_log`. Uniqueness rules that should only apply to live rows are partial unique indexes (`WHERE deleted_at IS NULL`).

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                       -- soft delete; NULL = live
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                       -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioner_working_hours (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,                 -- local to businesses.timezone
  end_time        time NOT NULL,
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday)
  WHERE deleted_at IS NULL;
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3) NOT NULL DEFAULT 'USD',
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  deleted_at      timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id) WHERE deleted_at IS NULL;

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
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Recurring appointments

A recurrence is a rule row in `appointment_series`. Its occurrences are materialised as ordinary `appointments` rows (linked by `series_id`), so the double-booking constraint, payments, reminders and audit all work per occurrence with no special cases. Occurrences are generated up to a rolling horizon (for example 90 days ahead) by `materialize_series`, which a nightly job can re-run.

```sql
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  start_date       date NOT NULL,                 -- first occurrence, local date
  start_time       time NOT NULL,                 -- local to businesses.timezone (DST-safe)
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),  -- snapshot
  freq             text NOT NULL CHECK (freq IN ('daily','weekly','monthly')),
  interval_count   integer NOT NULL DEFAULT 1 CHECK (interval_count >= 1),  -- every N days/weeks/months
  by_weekday       smallint[],                    -- weekly only, 0 = Sunday; NULL = weekday of start_date
  until_date       date,                          -- inclusive end
  occurrence_count integer CHECK (occurrence_count > 0),
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (until_date IS NOT NULL OR occurrence_count IS NOT NULL),   -- never open-ended
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (by_weekday IS NULL OR (freq = 'weekly' AND by_weekday <@ ARRAY[0,1,2,3,4,5,6]::smallint[]
                                AND cardinality(by_weekday) > 0)),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX appointment_series_customer_idx ON appointment_series (customer_id) WHERE deleted_at IS NULL;
```

`appointments` gains `series_id` and `original_starts_at` (see the appointments section). Generation is idempotent: it can be re-run at any time and only creates occurrences that don't exist yet.

```sql
CREATE FUNCTION materialize_series(p_series uuid, p_through date) RETURNS integer AS $$
DECLARE
  s  appointment_series%ROWTYPE;
  tz text;
  n  integer;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'series % not found', p_series; END IF;
  SELECT timezone INTO tz FROM businesses WHERE id = s.business_id;

  WITH matched AS (
    SELECT day, row_number() OVER (ORDER BY day) AS rn
    FROM (SELECT d::date AS day
          FROM generate_series(s.start_date::timestamp,
                               LEAST(s.until_date, p_through)::timestamp,   -- LEAST ignores NULL
                               interval '1 day') d) days
    WHERE CASE s.freq
      WHEN 'daily'   THEN (day - s.start_date) % s.interval_count = 0
      WHEN 'weekly'  THEN ((date_trunc('week', day)::date - date_trunc('week', s.start_date)::date) / 7)
                            % s.interval_count = 0
                          AND extract(dow FROM day)::smallint
                              = ANY (COALESCE(s.by_weekday, ARRAY[extract(dow FROM s.start_date)::smallint]))
      WHEN 'monthly' THEN extract(day FROM day) = extract(day FROM s.start_date)
                          AND ((extract(year FROM day) * 12 + extract(month FROM day))
                             - (extract(year FROM s.start_date) * 12 + extract(month FROM s.start_date)))
                              % s.interval_count = 0
    END
  )
  INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                            starts_at, ends_at, price_cents, deposit_cents, currency,
                            notes, series_id, original_starts_at)
  SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id,
         (m.day + s.start_time) AT TIME ZONE tz,
         (m.day + s.start_time) AT TIME ZONE tz + make_interval(mins => s.duration_minutes),
         v.price_cents, v.deposit_cents, v.currency,
         s.notes, s.id, (m.day + s.start_time) AT TIME ZONE tz
  FROM matched m
  JOIN services v ON v.id = s.service_id
  WHERE s.occurrence_count IS NULL OR m.rn <= s.occurrence_count
  ON CONFLICT DO NOTHING;      -- already generated, or the slot is taken (see below)

  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$ LANGUAGE plpgsql;
```

Usage:

```sql
-- weekly on Tuesday and Thursday for 10 sessions
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
                                start_date, start_time, duration_minutes, freq, by_weekday, occurrence_count)
VALUES ($1, $2, $3, $4, '2027-01-05', '09:30', 45, 'weekly', '{2,4}', 10);

SELECT materialize_series($series_id, current_date + 90);   -- returns how many rows were created

-- edit or cancel ONE occurrence: just update that appointment (original_starts_at keeps its identity)
UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1 AND business_id = $2;

-- end the series from a date: stop generation and cancel the future occurrences
UPDATE appointment_series SET until_date = $from - 1, occurrence_count = NULL WHERE id = $1;
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE series_id = $1 AND starts_at >= $from::timestamptz AND status IN ('pending','confirmed');
```

Occurrences that collide with an existing booking are skipped, not forced. To list them, compare the rule's expected dates with the rows that exist, or have the app pre-check availability before creating the series.

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  series_id    uuid,                             -- set when generated by a recurring series
  original_starts_at timestamptz,                -- slot the rule produced; unchanged if moved
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (original_starts_at IS NULL)),
  UNIQUE (business_id, id),                      -- target for payments FK
  UNIQUE (series_id, original_starts_at),        -- one row per occurrence; keeps generation idempotent
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),

  -- same-tenant guarantees
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx ON appointments (practitioner_id, starts_at);
```

## Payments (deposits and refunds)

One row per money movement. A deposit is a `deposit` row; a refund is a `refund` row pointing at the deposit it reverses. Partial and multiple refunds are allowed, and a trigger stops total refunds from exceeding the deposit.

```sql
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  parent_payment_id  uuid,                        -- refund -> the deposit being refunded
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text NOT NULL,               -- e.g. 'stripe'
  provider_ref       text,                        -- charge / refund id at the provider
  idempotency_key    text NOT NULL,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (parent_payment_id IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id)    REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, parent_payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_parent_idx      ON payments (parent_payment_id);

-- Refunds must reference a succeeded deposit on the same appointment and currency,
-- and total non-failed refunds must not exceed the deposit.
CREATE FUNCTION payments_check_refund() RETURNS trigger AS $$
DECLARE
  dep      payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  SELECT * INTO dep FROM payments WHERE id = NEW.parent_payment_id FOR UPDATE;  -- serialises concurrent refunds
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded'
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must reference a succeeded deposit on the same appointment and currency';
  END IF;

  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE parent_payment_id = NEW.parent_payment_id
     AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed deposit (%)', refunded + NEW.amount_cents, dep.amount_cents;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER payments_refund_guard
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_check_refund();
```

Net amount held for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded' AND deleted_at IS NULL
GROUP BY appointment_id;
```

## Soft deletes and audit log

Soft delete is `UPDATE ... SET deleted_at = now()`, and restore sets it back to `NULL`. Hard `DELETE` is blocked on every table unless a purge job sets `app.allow_hard_delete = 'on'` for its transaction. The app sets `app.actor_id` (a user or practitioner uuid) per transaction so the log knows who did it.

```sql
CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   uuid,                 -- no FK: the log must outlive purged tenants
  table_name    text NOT NULL,
  row_id        uuid NOT NULL,
  action        text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id      uuid,                 -- from app.actor_id
  changed_at    timestamptz NOT NULL DEFAULT now(),
  old_data      jsonb,
  new_data      jsonb,
  changed_cols  text[]
);
CREATE INDEX audit_log_row_idx      ON audit_log (table_name, row_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, changed_at DESC);

-- audit_log is append-only
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  act text;
  cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NEW; END IF;                       -- no-op update
    act := CASE WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
                ELSE 'update' END;
    SELECT array_agg(key) INTO cols FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM value;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data, changed_cols)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (COALESCE(n, o)->>'id')::uuid
         ELSE (COALESCE(n, o)->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (COALESCE(n, o)->>'id')::uuid,
    act,
    NULLIF(current_setting('app.actor_id', true), '')::uuid,
    o, n, cols
  );
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;

CREATE FUNCTION block_hard_delete() RETURNS trigger AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;

-- attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioner_working_hours','services',
    'practitioner_services','customers','appointment_series','appointments','payments'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION block_hard_delete()',
                   t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()',
                   t || '_audit', t);
  END LOOP;
END $$;
```

Usage:

```sql
BEGIN;
SELECT set_config('app.actor_id', '<user uuid>', true);       -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE id = $1 AND business_id = $2;
COMMIT;

-- history of one row
SELECT changed_at, action, actor_id, changed_cols FROM audit_log
WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```

## Indexes

Most indexes are declared next to their tables above. This section maps them to the main query patterns and adds the few that were missing. Indexes are partial on `deleted_at IS NULL` where the query only wants live rows, which keeps them small.

| Query pattern | Index that serves it |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments_business_start_idx` |
| One practitioner's schedule, and the availability check for free slots | `appointments_practitioner_start_idx` |
| Overlap check when booking | The `EXCLUDE USING gist` index on `appointments` (no extra index needed) |
| A customer's history, newest first | `appointments_customer_idx` |
| Occurrences of a series, and idempotent regeneration | `UNIQUE (series_id, original_starts_at)` |
| Series for a customer | `appointment_series_customer_idx` |
| Find customer by email, practitioner by email, business by slug | The partial unique indexes `customers_email_live`, `practitioners_email_live`, `businesses_slug_live` |
| Find customer by phone (reception desk lookup) | `customers_phone_idx` (new) |
| Search customers by name | `customers_name_trgm_idx` (new, optional) |
| Working hours for a practitioner on a weekday | `practitioner_working_hours_idx` |
| Which practitioners offer a service | `practitioner_services_service_idx` (new); the reverse direction uses `practitioner_services_live` |
| Active service list for a booking page | `services_active_idx` (new) |
| Payments for an appointment, refunds of a deposit | `payments_appointment_idx`, `payments_parent_idx` |
| Webhook and retry dedupe | `UNIQUE (provider, provider_ref)`, `UNIQUE (business_id, idempotency_key)` |
| History of one row, or of one business | `audit_log_row_idx`, `audit_log_business_idx` |

```sql
-- new indexes
CREATE INDEX customers_phone_idx ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

CREATE INDEX services_active_idx ON services (business_id, name)
  WHERE deleted_at IS NULL AND is_active;

CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id)
  WHERE deleted_at IS NULL;

-- optional: fuzzy name search ("jon" finds "Jonathan")
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX customers_name_trgm_idx ON customers USING gin (name gin_trgm_ops)
  WHERE deleted_at IS NULL;

-- the calendar indexes only ever serve live rows, so make them partial
-- (replaces the plain versions in the appointments section)
DROP INDEX appointments_business_start_idx;
DROP INDEX appointments_practitioner_start_idx;
CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_practitioner_start_idx ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
```

Typical calendar query these serve:

```sql
SELECT id, practitioner_id, customer_id, starts_at, ends_at, status
FROM appointments
WHERE business_id = $1
  AND starts_at >= $2 AND starts_at < $3      -- day or week bounds, converted from the business timezone
  AND deleted_at IS NULL
ORDER BY starts_at;
```

Notes: the composite foreign keys don't need their own indexes. Soft deletes mean parent rows are never hard-deleted, and the lookups above already lead with the same columns. Filtering by `status` on top of these is cheap, so there is no status index. Check with `EXPLAIN` once real data exists, and drop any index that `pg_stat_user_indexes` shows unused.

## Rationale

- **Double-booking is prevented by the database.** The `EXCLUDE ... gist` constraint rejects overlapping `pending`/`confirmed` appointments for one practitioner, so races between concurrent requests can't slip through. Cancelled and no-show rows drop out of the constraint and keep history.
- **Every table is scoped to a business.** This includes the join tables `practitioner_working_hours` and `practitioner_services`. Each has its own `business_id`, so row-level security and per-tenant exports or deletes need no joins.
- **Tenant integrity via composite FKs.** `(business_id, x_id)` references stop an appointment from pointing at a practitioner, service or customer from a different business. It also makes row-level security simple (`business_id = current_setting(...)`).
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. `businesses.timezone` is used to interpret `practitioner_working_hours` and to render times.
- **`ends_at` is stored, not derived.** If a service's duration changes later, existing appointments keep their original length. `price_cents`/`currency` are snapshotted for the same reason.
- **Customers are per business.** The same person at two businesses is two rows. That avoids cross-tenant data sharing. Add a global `users` table later if you want customer logins across businesses.
- **`practitioner_services` join table** models who can perform what, which is needed for availability queries.
- **Money as integer cents** plus a currency code, so there are no float rounding issues.
- **Text + CHECK instead of enums.** It is easier to change statuses in a migration. `citext` makes emails case-insensitive.
- **Soft deletes on every table, separate from `is_active`/`status`.** `deleted_at` means "removed, restorable"; `is_active` and `status` stay as business states. Hard `DELETE` is blocked by trigger, so a stray query or an `ON DELETE CASCADE` can't destroy data silently.
- **Uniqueness only among live rows.** Emails, slugs and `practitioner_services` pairs use partial unique indexes, so a soft-deleted row doesn't block re-creating the same value. The double-booking constraint ignores soft-deleted appointments too. The join table got a surrogate `id` primary key so rows can be deleted and re-added.
- **Soft deletes don't cascade.** Deleting a customer doesn't mark their appointments deleted; do that explicitly in the same transaction if you want it. Queries must filter `deleted_at IS NULL` (consider views or RLS); foreign keys do not check it.
- **Audit log is trigger-based and append-only.** One generic trigger writes old and new row as JSONB, the changed columns, and the actor from `app.actor_id`. Inserts, updates, soft deletes, restores and purges are distinguished. It has no FK to `businesses`, so history survives a purge. Because it copies full rows, treat it as sensitive: it holds customer PII and needs its own retention and redaction policy.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows, never edits to a balance, so history is auditable. Amounts are positive and `kind` gives direction. Refunds link to their deposit and a locking trigger prevents over-refunding under concurrency. `idempotency_key` and `UNIQUE (provider, provider_ref)` make retries and duplicate webhooks safe. Deposit amounts are snapshotted on the appointment like price.
- **Recurrence is a rule plus materialised rows.** `appointment_series` stores the rule (daily, weekly or monthly, every N, optional weekdays, end by date or count; never open-ended). Each occurrence is a real `appointments` row, so the double-booking constraint, deposits and refunds, and audit work unchanged, and one occurrence can be moved or cancelled without touching the rest. Local `start_time` plus the business timezone keeps 09:30 at 09:30 across DST. `UNIQUE (series_id, original_starts_at)` makes generation idempotent and stops a moved or cancelled occurrence from being regenerated. Clashing slots are skipped rather than failing the whole series. Monthly rules skip months without that day (the 31st). Price and deposit are snapshotted per occurrence when it is generated, not when the series is created.
- **Not included, on purpose:** time off or holidays, iCal/RRULE features (exceptions lists, "last Friday of the month"), balance payments beyond the deposit, payouts, reminders. Card data is never stored; keep only the provider's reference ids. Each fits as a new table keyed on `practitioner_id` or `appointment_id`.

## Changelog

1. Initial schema: businesses, practitioners, services, customers, appointments, with a short rationale.
2. Renamed staff to practitioners everywhere (tables, columns, indexes, prose).
3. Added payments (deposits and refunds). **Still in the design.**
4. Added customer tagging. **Removed again at request 7; not in the design.**
5. Made it multi-tenant, with every table scoped by `business_id`.
6. Added soft deletes to every table plus a trigger-based audit log.
7. Dropped the tagging system.
8. Added recurring appointments.
9. Added an indexes section.
