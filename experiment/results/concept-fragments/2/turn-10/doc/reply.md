# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) covering businesses, practitioners, services, customers and appointments. It also includes the two supporting tables you need for real availability: `practitioner_services` and `practitioner_working_hours`. Every table except `businesses` itself carries a `NOT NULL business_id`, and every foreign key between tenant tables is composite on `(business_id, id)`, so a row can never point at another tenant's data. Row-level security (last section) makes the database enforce the scoping too.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap constraint
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text        NOT NULL,
    slug        citext      NOT NULL,
    timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
    email       citext,
    phone       text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext      NOT NULL,
    phone        text,
    role         text        NOT NULL DEFAULT 'provider'
                 CHECK (role IN ('owner','admin','provider')),
    is_bookable  boolean     NOT NULL DEFAULT true,   -- shows up in the booking flow
    active       boolean     NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,
    UNIQUE (business_id, id)                          -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioner_working_hours (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid     NOT NULL,
    practitioner_id     uuid     NOT NULL,
    weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
    start_time   time     NOT NULL,
    end_time     time     NOT NULL,
    deleted_at   timestamptz,
    CHECK (end_time > start_time),
    FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Services and customers

```sql
CREATE TABLE services (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name             text        NOT NULL,
    description      text,
    duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
    buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
    price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
    currency         char(3)     NOT NULL DEFAULT 'USD',
    active           boolean     NOT NULL DEFAULT true,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,
    UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
    business_id uuid NOT NULL,
    practitioner_id    uuid NOT NULL,
    service_id  uuid NOT NULL,
    deleted_at  timestamptz,                  -- re-adding a pairing = clear this, not a new row
    PRIMARY KEY (practitioner_id, service_id),
    FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
    FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext,
    phone        text,
    notes        text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,
    UNIQUE (business_id, id),
    CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Appointments

```sql
CREATE TABLE appointments (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL,
    practitioner_id     uuid        NOT NULL,
    service_id   uuid        NOT NULL,
    customer_id  uuid        NOT NULL,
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

    UNIQUE (business_id, id),                         -- target for composite FKs (payments)

    FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
    FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
    FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

    -- No double-booking: one practitioner cannot have overlapping live appointments
    EXCLUDE USING gist (
        practitioner_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON appointments (practitioner_id, starts_at);
```

## Recurring appointments

A recurring booking is an `appointment_series` (the rule) plus ordinary `appointments` rows, one per occurrence, linked by `series_id`. Occurrences are real rows so the double-booking constraint, payments, reminders and reporting all work unchanged. A generator job creates occurrences up to a horizon (for example 90 days ahead) and tops it up daily.

```sql
CREATE TABLE appointment_series (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid     NOT NULL,
    practitioner_id  uuid     NOT NULL,
    service_id       uuid     NOT NULL,
    customer_id      uuid     NOT NULL,
    frequency        text     NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
    interval_count   smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
    weekdays         smallint[]                                               -- weekly only; 0 = Sunday
                     CHECK (weekdays IS NULL OR weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),
    day_of_month     smallint CHECK (day_of_month BETWEEN 1 AND 31),          -- monthly only
    start_date       date     NOT NULL,          -- local date of the first occurrence
    start_time       time     NOT NULL,          -- local wall-clock time, in businesses.timezone
    duration_minutes integer  NOT NULL CHECK (duration_minutes > 0),
    until_date       date,                       -- end condition: a date, a count, or neither
    max_occurrences  integer  CHECK (max_occurrences > 0),
    generated_through date,                      -- generator high-water mark (local date)
    notes            text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,                -- ended / cancelled series
    CHECK (until_date IS NULL OR max_occurrences IS NULL),
    CHECK (until_date IS NULL OR until_date >= start_date),
    CHECK (frequency = 'weekly' OR weekdays IS NULL),
    CHECK (frequency = 'monthly' OR day_of_month IS NULL),
    UNIQUE (business_id, id),
    FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
    FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
    FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX ON appointment_series (business_id, customer_id);
CREATE INDEX ON appointment_series (generated_through) WHERE deleted_at IS NULL;

-- Link occurrences to their series
ALTER TABLE appointments
    ADD COLUMN series_id       uuid,
    ADD COLUMN occurrence_date date,   -- the local date the rule generated; never changes, even if the appointment is moved
    ADD CONSTRAINT appointments_series_fk
        FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
    ADD CONSTRAINT appointments_series_pair
        CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence date: makes the generator idempotent and remembers exceptions
CREATE UNIQUE INDEX appointments_series_occurrence
    ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;
```

How it behaves:

- **Generating.** For each live series, compute the local dates from the rule between `generated_through` and the horizon. Convert `date + start_time` to `timestamptz` using `businesses.timezone` (so 09:00 stays 09:00 across DST). Insert with `ends_at = starts_at + duration`, and snapshot price and currency from the service. Then advance `generated_through`. Run it in a transaction per series. The unique index on `(series_id, occurrence_date)` means a re-run never duplicates.
- **Editing or cancelling one occurrence.** Update or cancel that appointment row. The row stays, so the generator won't recreate it. Moving it changes `starts_at` but not `occurrence_date`.
- **Editing "this and all future".** Set `until_date` on the old series to the day before, and create a new series from that date. Delete (soft) or update the future live occurrences of the old series in the same transaction.
- **Ending a series.** Set `deleted_at` on the series and cancel its future `pending` or `confirmed` occurrences. Past ones stay as history.
- **Conflicts.** The exclusion constraint still applies per occurrence. If one date clashes with another booking, that insert fails. Wrap each insert in a savepoint, skip the date, and report it back to the user. Don't use `ON CONFLICT DO NOTHING` here, because it hides the clash silently.
- **Monthly on day 29 to 31.** Months without that day need a rule. Pick one (clamp to the last day, or skip) and apply it in the generator.
- **Occurrence count.** With `max_occurrences`, the generator counts existing occurrences for the series, including cancelled ones, before creating more.
- **Payments.** Deposits attach to individual occurrences like any other appointment. Charging a series up front would need a separate design.

## Payments: deposits and refunds

Two tables. `payments` records money taken from a customer (a deposit or a final balance). `refunds` records money returned against a specific payment. Both are append-only ledgers: you never edit an amount, you add a row. `deleted_at` exists for uniformity but should only hide rows created by mistake (for example a test payment); real reversals are refunds.

```sql
-- Deposit required per service (0 = none). Add to services:
ALTER TABLE services
    ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
        CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    appointment_id uuid       NOT NULL,
    kind          text        NOT NULL DEFAULT 'deposit'
                  CHECK (kind IN ('deposit','balance','full')),
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed','cancelled')),
    provider      text        NOT NULL,                 -- e.g. 'stripe'
    provider_ref  text,                                 -- e.g. PaymentIntent / charge id
    failure_reason text,
    paid_at       timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz,
    UNIQUE (business_id, id),
    UNIQUE (provider, provider_ref),                    -- idempotency for webhooks
    FOREIGN KEY (business_id, appointment_id)
        REFERENCES appointments(business_id, id)
);
CREATE INDEX ON payments (appointment_id);

CREATE TABLE refunds (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    payment_id    uuid        NOT NULL,
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed')),
    reason        text,                                 -- e.g. 'customer_cancelled'
    provider_ref  text,
    refunded_by   uuid,                                 -- null if automatic
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz,
    UNIQUE (provider_ref),
    FOREIGN KEY (business_id, payment_id)
        REFERENCES payments(business_id, id),
    FOREIGN KEY (business_id, refunded_by)              -- skipped when refunded_by is null
        REFERENCES practitioners(business_id, id)
);
CREATE INDEX ON refunds (payment_id);
```

Rules to enforce in application code, inside a transaction that locks the payment row (`SELECT ... FOR UPDATE`):

- A refund may only be created against a `succeeded` payment.
- Sum of non-failed refunds for a payment must not exceed the payment's `amount_cents`. This is a cross-row rule, so a plain `CHECK` can't express it.
- Refund currency must equal the payment currency.

Net paid for an appointment:

```sql
SELECT a.id,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.status = 'succeeded' AND p.deleted_at IS NULL), 0)
     - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
                 JOIN payments p2 ON p2.id = r.payment_id
                 WHERE p2.appointment_id = a.id AND r.status <> 'failed'
                   AND r.deleted_at IS NULL AND p2.deleted_at IS NULL), 0) AS net_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
WHERE a.business_id = $1 AND a.deleted_at IS NULL
GROUP BY a.id;
```

## Soft deletes and audit log

Every table has a nullable `deleted_at timestamptz`. A row is live when it is `NULL`. Delete with `UPDATE ... SET deleted_at = now()`, never `DELETE`.

- **Uniqueness only among live rows.** Business slug, practitioner email and customer email are partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted customer's email can be reused.
- **Join table** `practitioner_services` keeps its primary key, so re-adding a pairing clears `deleted_at` instead of inserting.
- **Double-booking constraint** ignores soft-deleted appointments.
- **Reads must filter.** Every query needs `deleted_at IS NULL`. To make that automatic, add `deleted_at IS NULL` to the RLS `USING` clause or create `*_live` views. The sample queries above already filter.
- **Cascades don't fire on soft delete.** Soft-deleting a customer leaves their appointments live. Decide in application code whether to cascade, or add a trigger.
- **Hard delete** is still needed for privacy erasure requests. Do it from a privileged role; the audit log keeps only the ids and diffs, so scrub personal data there too.

```sql
CREATE TABLE audit_log (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at  timestamptz NOT NULL DEFAULT now(),
    business_id  uuid,                                  -- null only for businesses without a tenant context
    table_name   text        NOT NULL,
    row_id       uuid,                                  -- null for join tables with composite keys
    action       text        NOT NULL CHECK (action IN ('insert','update','delete','soft_delete','restore')),
    actor_id     uuid,                                  -- practitioner or system user; null = system/webhook
    old_data     jsonb,
    new_data     jsonb,
    txid         bigint      NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;
  IF act = 'update' AND (o - 'updated_at') = (n - 'updated_at') THEN
    RETURN NULL;                                        -- no real change
  END IF;
  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME, (r->>'id')::uuid, act,
    nullif(current_setting('app.user_id', true), '')::uuid,
    o, n);
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'businesses','practitioners','practitioner_working_hours','services','practitioner_services',
    'customers','appointment_series','appointments','payments','refunds'
  ] LOOP
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_trigger()', t);
  END LOOP;
END $$;

-- Append-only, tenant-scoped, readable but not editable by the app role
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id', true)::uuid);
REVOKE ALL ON audit_log FROM app_role;                  -- your non-superuser app role
GRANT SELECT ON audit_log TO app_role;
```

The app sets the actor once per transaction, next to the tenant: `SELECT set_config('app.user_id', '<practitioner uuid>', true);`. The trigger is `SECURITY DEFINER` so it can insert even though the app role has no write access to `audit_log`. Run the `CREATE FUNCTION` as a role that can write the table.

What the log records: every insert, update and hard delete, with full before and after rows as JSON. Updates that change nothing but `updated_at` are skipped. Soft deletes and restores get their own `action` values, so "who deleted this and when" is a single query:

```sql
SELECT occurred_at, actor_id, old_data, new_data
FROM audit_log
WHERE business_id = $1 AND table_name = 'customers' AND row_id = $2
ORDER BY occurred_at;
```

## Indexes

Primary keys, `UNIQUE` constraints and the partial unique indexes (slug, practitioner email, customer email) already exist above. This section maps the main query patterns to indexes. Every tenant query starts with `business_id`, and most only want live rows, so the new indexes are partial on `deleted_at IS NULL`.

| Query pattern | Index | Defined |
|---|---|---|
| Calendar view: a business's appointments in a date range | `appointments (business_id, starts_at)` | above |
| One practitioner's day or week | `appointments (practitioner_id, starts_at)` | above |
| Availability check and double-booking | GiST index behind the `EXCLUDE` constraint (`practitioner_id`, `tstzrange`) | automatic |
| A customer's history, newest first | `appointments (customer_id, starts_at DESC)` | above |
| Working hours for a practitioner on a weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` | above |
| Which practitioners offer a service | `practitioner_services (service_id, practitioner_id)` | new |
| Booking page: active services and bookable practitioners | partial indexes on `services` and `practitioners` | new |
| Customer lookup by phone | `customers (business_id, phone)` | new |
| Customer search by name | trigram index on `customers (name)` | new, optional |
| Reminders: upcoming confirmed appointments | `appointments (starts_at)` where `status = 'confirmed'` | new |
| Filter by status within a business | `appointments (business_id, status, starts_at)` | new |
| Appointments for a service (reports, FK checks) | `appointments (service_id)` | new |
| Series generator: series that need topping up | `appointment_series (generated_through)` | above |
| Occurrences of a series | unique index on `(series_id, occurrence_date)` | above |
| Payments for an appointment, refunds for a payment | `payments (appointment_id)`, `refunds (payment_id)` | above |
| Stale `pending` payments cleanup job | `payments (created_at)` where `status = 'pending'` | new |
| Webhook lookup by provider reference | `UNIQUE (provider, provider_ref)` | automatic |
| Audit history of a row, or of a tenant | `audit_log (table_name, row_id, ...)`, `(business_id, occurred_at DESC)` | above |

```sql
-- Reverse of the primary key: "who can do this service?"
CREATE INDEX ON practitioner_services (service_id, practitioner_id) WHERE deleted_at IS NULL;

-- Booking page
CREATE INDEX ON services (business_id) WHERE active AND deleted_at IS NULL;
CREATE INDEX ON practitioners (business_id) WHERE is_bookable AND active AND deleted_at IS NULL;

-- Customer lookup
CREATE INDEX ON customers (business_id, phone) WHERE phone IS NOT NULL AND deleted_at IS NULL;
-- Optional fuzzy name search (needs CREATE EXTENSION pg_trgm):
CREATE INDEX customers_name_trgm ON customers USING gin (name gin_trgm_ops) WHERE deleted_at IS NULL;

-- Appointments
CREATE INDEX ON appointments (starts_at) WHERE status = 'confirmed' AND deleted_at IS NULL;  -- reminder job
CREATE INDEX ON appointments (business_id, status, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (service_id);

-- Payments
CREATE INDEX ON payments (created_at) WHERE status = 'pending' AND deleted_at IS NULL;
```

Notes:

- **Availability** is answered from three sources: working hours (the weekday index), existing appointments for the practitioner in the window (the exclusion constraint's GiST index), and `practitioner_services`. The `(practitioner_id, starts_at)` btree is still worth keeping for ordered range scans.
- **Foreign keys are not indexed automatically in Postgres.** Most child FKs are covered by the indexes above. `appointments (service_id)` is added so that service updates and deletes do not scan the table.
- **Keep the set small.** Each index slows writes on the busiest table. If the status index isn't used by a real query, drop it. Check `pg_stat_user_indexes` after launch.
- **Reads must still filter `deleted_at IS NULL`**, or the partial indexes won't be used.

## Rationale

- **UUID primary keys.** They are safe to expose in URLs and easy to merge across tenants. Use `bigint identity` instead if you prefer smaller indexes.
- **`timestamptz` everywhere, plus `businesses.timezone`.** Instants are stored in UTC. The business's IANA timezone is used to render times and to interpret `practitioner_working_hours`, which are local wall-clock times. That keeps DST correct.
- **Tenant isolation through composite FKs.** `UNIQUE (business_id, id)` on practitioners, services and customers lets child rows reference `(business_id, x_id)`. An appointment therefore cannot link a practitioner from one business to a customer from another. This holds for every child table, including `practitioner_working_hours`, `practitioner_services`, `payments` and `refunds` (including `refunds.refunded_by`). It also makes row-level security on `business_id` straightforward.
- **Global uniqueness on provider references.** `UNIQUE (provider, provider_ref)` on payments and `UNIQUE (provider_ref)` on refunds stay global on purpose. A webhook arrives before you know the tenant, and the provider's ids are already globally unique. The row's `business_id` is then read from the matching record.
- **Double-booking prevented in the database.** The `EXCLUDE USING gist` constraint with `tstzrange` rejects overlapping `pending` or `confirmed` appointments for the same practitioner, even under concurrent inserts. Cancelled and no-show rows don't block the slot. The `[)` range lets back-to-back appointments touch.
- **Snapshot price and currency on the appointment.** Changing a service's price later does not rewrite history. `ends_at` is stored rather than derived from `duration_minutes`, for the same reason.
- **`practitioner_services` join table.** It models who can perform what, which the availability query needs.
- **Customers are per business.** The same person at two businesses is two rows. This avoids cross-tenant data leakage and simplifies privacy and deletion requests. Email is unique per business and nullable, with a check that either email or phone is present.
- **`text` plus `CHECK` for enums.** This is easier to migrate than native `ENUM` types.
- **Soft delete and deactivation.** Every table has `deleted_at`, so history stays valid and deletes are reversible. `active` flags on practitioners and services remain for "temporarily unavailable", which is different from deleted. Appointment FKs deliberately have no cascade, so you can't accidentally hard-delete history. See the soft delete section for the uniqueness and cascade consequences.
- **Audit log by trigger.** A row-level trigger captures every change regardless of which code path made it, including manual SQL. It records the actor from a transaction-local setting, like the tenant.
- **Not included (add when needed):** practitioners time off, notifications, and multi-service appointments (an `appointment_items` table). `practitioner_working_hours` already supports split shifts through multiple rows per day.
- **Recurring appointments are materialized.** Each occurrence is a normal `appointments` row linked to an `appointment_series`, so the overlap constraint, payments and reporting need no special cases. Local wall-clock time plus the business timezone keeps a weekly 09:00 at 09:00 across DST. `(series_id, occurrence_date)` is unique so generation is idempotent and single-occurrence exceptions survive.
- **Payments are a ledger.** `payments` and `refunds` are insert-only; amounts are never edited, so history and reconciliation stay intact. `UNIQUE (provider, provider_ref)` makes payment-provider webhooks idempotent. Deposit amount lives on the service (`deposit_cents`); the amount actually charged is stored on the payment. Refunds point at a payment, which allows partial and multiple refunds. Whether a cancellation earns a refund is a policy decision for application code.

## Row-level security

The composite FKs stop cross-tenant links. RLS stops cross-tenant reads and writes. The application sets the tenant once per transaction, and every policy compares `business_id` to it.

```sql
-- Per request / transaction, after authenticating the user:
--   SELECT set_config('app.business_id', '<uuid>', true);   -- true = transaction-local

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','services','practitioner_services','customers',
    'appointment_series','appointments','payments','refunds'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'', true)::uuid)
         WITH CHECK (business_id = current_setting(''app.business_id'', true)::uuid)', t);
  END LOOP;
END $$;

-- businesses is the tenant row itself, so it is scoped by id
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id', true)::uuid);
```

- The audit log has its own read-only policy in the soft delete section, so it is not in this loop.
- If `app.business_id` is unset, `current_setting(..., true)` returns null, the comparison is null, and no rows are visible. It fails closed.
- The app must connect as a role that is not a superuser and does not have `BYPASSRLS`. Superusers and roles with `BYPASSRLS` skip every policy. `FORCE` also applies the policies to the table owner.
- Pre-tenant paths need a separate privileged role or a `SECURITY DEFINER` function. Examples are looking up a business by `slug` on a public booking page, or resolving a payment webhook by `provider_ref`.

## Changelog

1. **Base schema.** Businesses, practitioners, services, customers and appointments, with a double-booking exclusion constraint.
2. **Payments.** `payments` and `refunds` ledger tables and `services.deposit_cents`.
3. **Customer tags (dropped).** Added `tags` and `customer_tags`. You removed them in request 6, so they are not in the design.
4. **Multi-tenant pass.** `business_id` and composite FKs on every tenant table, plus row-level security.
5. **Soft deletes and audit log.** `deleted_at` on all tables, partial unique indexes, and a trigger-based `audit_log`.
6. **Tags removed.** `tags` and `customer_tags` dropped everywhere.
7. **Recurring appointments.** `appointment_series` and `appointments.series_id` with `occurrence_date`.
8. **Indexes.** Query-pattern table and new partial indexes.
