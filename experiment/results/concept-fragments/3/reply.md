# Bookings app: Postgres schema

Multi-tenant schema: every table is scoped to a `business` via `business_id`, and composite foreign keys keep references inside one business. Practitioners perform services, customers book appointments with a practitioner for a service. Requires `btree_gist` (for the double-booking constraint) and `citext` (for case-insensitive emails and slugs).

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                     -- soft delete: NULL = live
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                   -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioners_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  starts_at time NOT NULL,                   -- local to business timezone
  ends_at   time NOT NULL,
  deleted_at timestamptz,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioners_working_hours (business_id, practitioner_id, weekday);
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioners_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id     uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no overlapping live, active appointments for the same practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
```

## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows (the occurrences). Occurrences are materialized ahead of time, so the double-booking constraint, payments, reminders and reporting all keep working unchanged. Editing one occurrence never touches the rule.

```sql
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  -- the rule, in the business's wall-clock time (so 9:00 stays 9:00 across DST)
  timezone         text NOT NULL,                       -- snapshot of businesses.timezone
  start_date       date NOT NULL,                       -- first occurrence
  start_time       time NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  frequency        text NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_count   integer NOT NULL DEFAULT 1 CHECK (interval_count > 0),   -- every N days/weeks/months
  weekdays         smallint[],                          -- weekly only; 0 = Sunday. NULL = weekday of start_date
  until_date       date,                                -- end condition: a date,
  max_occurrences  integer CHECK (max_occurrences > 0), -- or a count (not both)
  -- snapshots copied onto each occurrence
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  currency         char(3) NOT NULL,
  notes            text,
  generated_through date,                               -- occurrences exist up to this local date
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','cancelled')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (until_date IS NULL OR max_occurrences IS NULL),
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly' AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  CHECK (deposit_cents <= price_cents),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX ON appointment_series (business_id, status) WHERE deleted_at IS NULL;

ALTER TABLE appointments
  ADD COLUMN series_id      uuid,
  ADD COLUMN occurrence_date date,                      -- the rule's local date for this slot; never changes
  ADD CONSTRAINT appointments_series_fk
    FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  ADD CONSTRAINT appointments_series_pair
    CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- one row per rule slot, so regenerating is idempotent (INSERT ... ON CONFLICT DO NOTHING)
CREATE UNIQUE INDEX appointments_series_slot ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL;
```

How it works:

- **Create:** insert the series, then generate occurrences from `start_date` up to a horizon (say 90 days, or `until_date` / `max_occurrences` if sooner) in one transaction. Compute each `starts_at` as `(date + start_time) AT TIME ZONE timezone`, so DST is handled. Set `generated_through`.
- **Conflicts:** each occurrence is a normal row, so the exclusion constraint applies. Insert each one separately (savepoint or `ON CONFLICT DO NOTHING`) and report the dates that collided, so the customer can skip or move them. Don't fail the whole series for one clash.
- **Keep it rolling:** a nightly job extends `generated_through` for active open-ended series. `appointments_series_slot` makes this safe to rerun.
- **Change one occurrence:** update that appointment (move it, cancel it, add notes). `occurrence_date` stays put, so regeneration won't recreate a slot you moved or cancelled.
- **Change "this and following":** set `until_date` on the old series to the day before, cancel its future untouched occurrences, and create a new series from that date. History stays accurate.
- **Cancel the series:** set `status = 'cancelled'` and cancel future occurrences (`starts_at > now()`, status `pending` or `confirmed`) in the same transaction. Past ones are left alone.
- **Payments:** deposits attach to individual occurrences, unchanged. Whether a series needs one deposit up front or one per occurrence is a policy decision for the app.

## Payments (deposits and refunds)

An appointment can require a deposit (set per service, snapshotted on the appointment). Money movement is an append-only ledger: each deposit and each refund is its own row in `payments`, and a refund points at the deposit it reverses. Balances are derived, never stored.

```sql
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  ADD CONSTRAINT services_deposit_le_price CHECK (deposit_cents <= price_cents);

ALTER TABLE appointments
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot at booking time
  ADD CONSTRAINT appointments_deposit_le_price CHECK (deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),   -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  refunds_payment_id uuid,                                        -- set only on refunds
  provider           text NOT NULL DEFAULT 'stripe',
  provider_ref       text,                                        -- e.g. charge / refund id
  idempotency_key    text NOT NULL,
  reason             text,
  failure_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  UNIQUE (business_id, idempotency_key),
  UNIQUE (business_id, id),
  UNIQUE (business_id, provider, provider_ref),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL))
);

-- appointments needs a (business_id, id) key for the composite FK above
ALTER TABLE appointments ADD UNIQUE (business_id, id);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL;

-- Net amount held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id, a.id AS appointment_id,
       COALESCE(SUM(CASE WHEN p.kind = 'deposit' THEN p.amount_cents ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.status = 'succeeded' AND p.deleted_at IS NULL
GROUP BY a.business_id, a.id;
```

How it works:

- **Take a deposit:** insert a `deposit` row as `pending` with a client-generated `idempotency_key`, call the provider, then mark it `succeeded` or `failed` (usually from the provider webhook). Confirm the appointment once the deposit succeeds.
- **Refund:** insert a `refund` row referencing the deposit via `refunds_payment_id`. The app must check, inside one transaction that locks the deposit row (`SELECT ... FOR UPDATE`), that succeeded plus pending refunds don't exceed the deposit amount. That rule spans rows, so a plain constraint can't enforce it. Partial refunds work, and so do several refunds against one deposit.
- **Refund policy** (for example, full refund if cancelled 24 hours or more ahead) is application logic. The schema only records what happened, and `reason` can say why.
- **Safe retries:** `idempotency_key` stops a retried request from charging or refunding twice. `provider_ref` is unique per business so a replayed webhook can't create a duplicate.

## Soft deletes and audit log

Every table above has a nullable `deleted_at`: `NULL` means live, a timestamp means deleted. Deleting is `UPDATE ... SET deleted_at = now()`, restoring is setting it back to `NULL`. Uniqueness that should only apply to live rows (slug, emails) uses partial unique indexes, so a deleted name can be reused. The double-booking constraint ignores deleted appointments. Keys that must never be reused (`idempotency_key`, `provider_ref`) stay fully unique.

```sql
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  uuid,                     -- no FK: the log must outlive the business
  table_name   text NOT NULL,
  row_id       text,                     -- id, or "a:b" for join tables
  action       text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id     uuid,                     -- who did it (see below)
  old_data     jsonb,
  new_data     jsonb,
  changed      text[],                   -- column names that changed (updates)
  txid         bigint NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text; chg text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO chg FROM jsonb_each(n)
      WHERE key <> 'updated_at' AND o->key IS DISTINCT FROM n->key;
    IF chg IS NULL THEN RETURN NULL; END IF;          -- nothing meaningful changed
    act := CASE
      WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
      ELSE 'update' END;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data, changed)
  VALUES (
    COALESCE((r->>'business_id')::uuid, CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    COALESCE(r->>'id', concat_ws(':', r->>'practitioner_id', r->>'service_id')),
    act,
    nullif(current_setting('app.actor_id', true), '')::uuid,
    o, n, chg
  );
  RETURN NULL;
END $$;

-- attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioners_working_hours','services',
    'practitioners_services','customers','appointment_series','appointments','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
  END LOOP;
END $$;

-- append-only: block edits and deletes of the log itself
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
```

How it works:

- **Who did it:** at the start of each request's transaction, run `SELECT set_config('app.actor_id', '<practitioner uuid>', true);`. It is transaction-local, so pooled connections don't leak it. If unset, `actor_id` is `NULL` (system or migration).
- **History of a row:** `SELECT * FROM audit_log WHERE table_name = 'customers' AND row_id = '<id>' ORDER BY id;`. One business's activity: filter on `business_id` and `occurred_at`.
- **Reading live data:** add `deleted_at IS NULL`, or wrap each table in a `*_live` view if you want that hidden from queries.
- **Soft delete does not cascade.** Deleting a practitioner or customer leaves their appointments live, so delete or cancel those in the same transaction. Hard `DELETE` (and `ON DELETE CASCADE`) still work, are logged as `delete`, and should be reserved for purges.

## Indexes

Main query patterns and the index that serves each. Most already exist above. Two are added here (marked new).

| Query pattern | Index |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments (business_id, starts_at)` |
| One practitioner's calendar / availability check (`practitioner_id`, `starts_at` range) | **new** `appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL` |
| Overlap check when booking | the `EXCLUDE USING gist` index; queries must repeat its `WHERE` (live, `pending`/`confirmed`) to use it |
| Customer's booking history | `appointments (customer_id, starts_at)` |
| Working hours when generating slots | `practitioners_working_hours (business_id, practitioner_id, weekday)` |
| Look up business by slug, practitioner or customer by email | partial unique indexes on live rows |
| Series: active series per business, nightly extension | `appointment_series (business_id, status) WHERE deleted_at IS NULL` |
| Series: occurrences of a series, idempotent regeneration | `appointments_series_slot (series_id, occurrence_date)` |
| Payments for an appointment, balances | `payments (business_id, appointment_id)` |
| Refunds against a deposit | `payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL` |
| Webhook replay and retry lookups | unique `(business_id, provider, provider_ref)` and `(business_id, idempotency_key)` |
| Audit history of a row, or of a business | `audit_log (table_name, row_id, occurred_at DESC)` and `(business_id, occurred_at DESC)` |

```sql
-- new: practitioner calendar and "who is free" queries
CREATE INDEX appointments_practitioner_time ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;

-- new: reminder job scans upcoming bookings across all businesses
CREATE INDEX appointments_upcoming ON appointments (starts_at)
  WHERE status IN ('pending','confirmed') AND deleted_at IS NULL;
```

Notes:

- **Foreign keys are not indexed automatically in Postgres.** Only `customer_id` and `series_id` lookups are covered above. Add indexes on `service_id` if you list bookings per service. They matter on delete or update of the parent row too.
- **Range queries read `starts_at >= $from AND starts_at < $to`.** Don't wrap the column in a function, or the index is skipped.
- **Don't index `status` alone.** It has few values. The partial indexes above cover the useful subsets.
- Revisit once there is real data: check `EXPLAIN (ANALYZE)` on the calendar and availability queries before adding more.

## Rationale

- **Tenant isolation by construction.** Every table carries `business_id` (including `practitioners_working_hours`, and `payments` refunds now point at their deposit via a composite FK), and composite FKs `(business_id, x_id)` make it impossible to link, say, a customer from one business to a practitioner from another. It also makes row-level security simple.
- **No double booking at the database level.** The `EXCLUDE USING gist` constraint rejects overlapping `pending`/`confirmed` appointments for a practitioner, even under concurrent requests. Cancelled and completed rows are excluded, so slots free up on cancellation.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled in the app when generating slots.
- **Price and currency are snapshotted** on the appointment, so later service price changes don't rewrite history.
- **Soft deletes everywhere** via `deleted_at`, separate from `active` (which just hides a practitioner or service from booking). Uniqueness uses partial indexes on live rows. Appointments reference practitioners and services with no cascade on purpose.
- **Audit log is trigger-based and append-only,** so no code path can forget to write it. It stores old and new row as `jsonb`, the actor from a transaction-local setting, and distinguishes `soft_delete` and `restore` from plain updates.
- **Customers are per-business**, not global accounts. A person visiting two businesses is two rows, which avoids cross-tenant data sharing. Add a `users` table later if customers need logins.
- **UUID keys** are safe to expose in URLs. Swap to `bigint identity` if you prefer smaller indexes.
- **Not included (add as needed):** time-off/blackout dates, multiple locations, full RRULE support (e.g. "2nd Tuesday"), reminders/notifications, an `updated_at` trigger.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows with positive amounts, and balances are derived. This keeps an audit trail and makes partial and multiple refunds natural. The cap on total refunds per deposit is enforced in application code under a row lock.
- **Recurring appointments are rules plus materialized rows.** The series stores the rule in wall-clock time, and occurrences are real appointments. Overlap prevention, payments and audit need no special cases, and one-off edits are just edits. `(series_id, occurrence_date)` keeps generation idempotent.

## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, plus rationale.
2. Added payments: deposits and refunds as an append-only ledger.
3. Added customer tagging. **Removed in step 7**, so it is not in the design.
4. Made the schema multi-tenant: `business_id` on every table, with composite FKs.
5. Renamed `staff` to `practitioners` everywhere.
6. Added soft deletes (`deleted_at`) and a trigger-based audit log.
7. Dropped the tagging system (you decided not to build it).
8. Added recurring appointments (series rules plus materialized occurrences).
9. Added the indexes section for the main query patterns.
