# Bookings App: Postgres Schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;       -- case-insensitive email

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TYPE recurrence_frequency AS ENUM ('daily', 'weekly', 'monthly');

-- Every table below has `deleted_at timestamptz` (NULL = live). Rows are never
-- hard-deleted by the app; uniqueness rules apply to live rows only (partial indexes).

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        text        NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
CREATE UNIQUE INDEX ON businesses (slug) WHERE deleted_at IS NULL;

-- practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                             -- target for composite FKs
);
CREATE UNIQUE INDEX ON practitioners (business_id, email) WHERE deleted_at IS NULL;

-- practitioner weekly availability (local time in business timezone)
CREATE TABLE practitioner_working_hours (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  weekday          smallint    NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time       time        NOT NULL,
  end_time         time        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3)       NOT NULL DEFAULT 'USD',
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents)
);

-- which practitioners can perform which services
-- (re-adding a removed pair = clear deleted_at on the existing row)
CREATE TABLE practitioner_services (
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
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
  UNIQUE (business_id, id),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE UNIQUE INDEX ON customers (business_id, email) WHERE deleted_at IS NULL;

-- recurring appointment series: the rule. Occurrences are materialized as appointments rows.
CREATE TABLE appointment_series (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint      NOT NULL,
  practitioner_id   bigint      NOT NULL,
  service_id        bigint      NOT NULL,
  customer_id       bigint      NOT NULL,
  frequency         recurrence_frequency NOT NULL,
  interval_count    smallint    NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays          smallint[],                      -- weekly only; 0 = Sunday
  start_date        date        NOT NULL,            -- local date in business timezone
  start_time        time        NOT NULL,            -- local time in business timezone
  duration_minutes  integer     NOT NULL CHECK (duration_minutes > 0),  -- snapshot of the service
  end_date          date,                            -- last possible date, inclusive
  max_occurrences   integer     CHECK (max_occurrences > 0),
  generated_through date,                            -- occurrences exist up to this local date
  split_from_id     bigint,                          -- series this one continues ("this and following")
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,

  UNIQUE (business_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (weekdays IS NULL OR weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),
  CHECK ((frequency = 'weekly') = (weekdays IS NOT NULL AND cardinality(weekdays) > 0)),

  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, split_from_id)   REFERENCES appointment_series(business_id, id)
);

CREATE INDEX ON appointment_series (business_id, customer_id) WHERE deleted_at IS NULL;
-- the generator's work queue: open-ended or not-yet-fully-generated live series
CREATE INDEX ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND (end_date IS NULL OR generated_through < end_date);

-- appointments
CREATE TABLE appointments (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  customer_id      bigint      NOT NULL,
  series_id        bigint,                 -- set if generated from a recurring series
  original_starts_at timestamptz,          -- the slot the rule produced; stays put if the occurrence is moved
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  status           appointment_status NOT NULL DEFAULT 'pending',
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents    integer     NOT NULL DEFAULT 0,                 -- snapshot of required deposit
  currency         char(3)     NOT NULL,
  notes            text,
  cancelled_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,

  UNIQUE (business_id, id),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents),
  CHECK ((series_id IS NULL) = (original_starts_at IS NULL)),

  -- tenant-consistent foreign keys
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),

  -- no double-booking a practitioner (soft-deleted rows free their slot)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

-- one row per occurrence per series, including cancelled ones, so the generator never recreates them
CREATE UNIQUE INDEX ON appointments (series_id, original_starts_at)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL;

-- payments: append-only ledger of money movements per appointment
CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint         NOT NULL,
  appointment_id     bigint         NOT NULL,
  kind               payment_kind   NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)        NOT NULL,
  refund_of_id       bigint,                                            -- set only for refunds
  refund_reason      text,
  provider           text           NOT NULL,                           -- e.g. 'stripe'
  provider_ref       text           NOT NULL,                           -- charge/refund id at the provider
  idempotency_key    text,
  failure_reason     text,
  created_at         timestamptz    NOT NULL DEFAULT now(),
  settled_at         timestamptz,
  deleted_at         timestamptz,

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),               -- deliberately includes deleted rows
  UNIQUE (business_id, idempotency_key),

  FOREIGN KEY (business_id, appointment_id)
    REFERENCES appointments(business_id, id),
  -- a refund must point at a payment on the same appointment
  FOREIGN KEY (appointment_id, refund_of_id)
    REFERENCES payments(appointment_id, id),
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL))
);

CREATE INDEX ON payments (appointment_id) WHERE deleted_at IS NULL;
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;

-- Net paid per live appointment (ignores soft-deleted payments)
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_cents
                         ELSE p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.business_id, a.id;
ALTER VIEW appointment_balances SET (security_invoker = true);  -- PG 15+; so RLS applies to the caller

CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_services (business_id, service_id)           WHERE deleted_at IS NULL;

CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (customer_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioners (business_id) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX ON services (business_id)      WHERE is_active AND deleted_at IS NULL;

-- Audit log: append-only, written by triggers, one row per change
CREATE TYPE audit_action AS ENUM ('insert', 'update', 'soft_delete', 'restore', 'delete');

CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz  NOT NULL DEFAULT now(),
  business_id  bigint,                      -- no FK: the log must outlive a purged tenant
  actor        text,                        -- from SET LOCAL app.actor (user id, 'system', ...)
  table_name   text         NOT NULL,
  record_id    text         NOT NULL,       -- PK value(s); composite keys joined with ','
  action       audit_action NOT NULL,
  old_data     jsonb,                       -- full row on delete; changed columns only on update
  new_data     jsonb,                       -- full row on insert; changed columns only on update
  txid         bigint       NOT NULL DEFAULT txid_current()
);

CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, record_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  old_j jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  new_j jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  src   jsonb := COALESCE(new_j, old_j);
  act   audit_action;
  old_d jsonb;
  new_d jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    act := 'insert';  new_d := new_j;
  ELSIF TG_OP = 'DELETE' THEN
    act := 'delete';  old_d := old_j;
  ELSE
    SELECT jsonb_object_agg(n.key, n.value), jsonb_object_agg(n.key, old_j -> n.key)
      INTO new_d, old_d
      FROM jsonb_each(new_j) AS n
     WHERE n.key <> 'updated_at' AND (old_j -> n.key) IS DISTINCT FROM n.value;
    IF new_d IS NULL THEN RETURN NULL; END IF;          -- nothing but updated_at changed
    act := (CASE
      WHEN old_j ->> 'deleted_at' IS NULL     AND new_j ->> 'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN old_j ->> 'deleted_at' IS NOT NULL AND new_j ->> 'deleted_at' IS NULL     THEN 'restore'
      ELSE 'update' END)::audit_action;
  END IF;

  INSERT INTO audit_log (business_id, actor, table_name, record_id, action, old_data, new_data)
  VALUES (
    COALESCE((src ->> 'business_id')::bigint,
             CASE WHEN TG_TABLE_NAME = 'businesses' THEN (src ->> 'id')::bigint END),
    current_setting('app.actor', true),
    TG_TABLE_NAME,
    (SELECT string_agg(src ->> c, ',') FROM unnest(TG_ARGV) AS c),  -- TG_ARGV = PK columns
    act, old_d, new_d
  );
  RETURN NULL;
END $$;

-- attach to every table: 'table:pk_col[,pk_col]'
DO $$
DECLARE spec text;
BEGIN
  FOREACH spec IN ARRAY ARRAY[
    'businesses:id', 'practitioners:id', 'practitioner_working_hours:id',
    'services:id', 'practitioner_services:practitioner_id,service_id',
    'customers:id',
    'appointment_series:id', 'appointments:id', 'payments:id'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION audit_row(%s)',
      split_part(spec, ':', 1),
      (SELECT string_agg(quote_literal(c), ',')
         FROM unnest(string_to_array(split_part(spec, ':', 2), ',')) AS c));
  END LOOP;
END $$;

-- the log itself cannot be edited, deleted or truncated
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- Row-level security: every request sets its tenant and actor, e.g.
--   SET LOCAL app.business_id = '42';   (inside the transaction)
--   SET LOCAL app.actor = 'user:17';
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','services','practitioner_services','customers',
    'appointment_series','appointments','payments'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'')::bigint)
         WITH CHECK (business_id = current_setting(''app.business_id'')::bigint)', t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id')::bigint);

-- audit_log: tenants can read their own entries and nothing else. Inserts come from the
-- SECURITY DEFINER trigger (table owner, not FORCEd), so the app role needs no write grant.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::bigint);

-- Privileges for the app role (name is an example): no hard deletes, read-only log
-- REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM app_user;
-- REVOKE ALL ON audit_log FROM app_user;  GRANT SELECT ON audit_log TO app_user;
```

## Indexes

Most indexes are already declared next to their tables above. This section maps each main query pattern to the index that serves it, and adds the few that were missing. Nearly all are **partial on `deleted_at IS NULL`**, so soft-deleted rows cost nothing on hot paths. Queries must repeat that predicate to use them. Primary keys and unique constraints create their own indexes and aren't repeated here.

| Query pattern | Index | Status |
|---|---|---|
| Public booking page: business by slug | unique `businesses (slug)` live | existing |
| Calendar: a business's appointments in a date range | `appointments (business_id, starts_at)` live | existing |
| One practitioner's day or week, any status | `appointments (practitioner_id, starts_at)` live | **new** |
| Availability check: does this practitioner have an active appointment overlapping a range | GiST index behind the exclusion constraint | existing (see note) |
| A customer's booking history | `appointments (customer_id, starts_at)` live | existing |
| Appointments for a service (reports, and checks before retiring one) | `appointments (service_id)` live | **new** |
| Customer lookup by email | unique `customers (business_id, email)` live | existing |
| Customer lookup by phone | `customers (business_id, phone)` live | **new** |
| Customer search by name (type-ahead, substring) | GIN trigram `customers (business_id, full_name)` live | **new** |
| Bookable services and active practitioners for a business | `services` and `practitioners (business_id) WHERE is_active` live | existing |
| Which services a practitioner offers | primary key `practitioner_services (practitioner_id, service_id)` | existing |
| Which practitioners offer a service | `practitioner_services (business_id, service_id)` live | existing |
| A practitioner's weekly hours | `practitioner_working_hours (business_id, practitioner_id)` live | existing |
| Payments for an appointment, and its balance | `payments (appointment_id)` live | existing |
| Refunds issued against a payment | `payments (refund_of_id)` | existing |
| Provider webhook: find a payment by provider reference | unique `payments (provider, provider_ref)` | existing |
| Reconciliation job: stale `pending` payments | `payments (created_at)` where pending and live | **new** |
| Occurrences of a series, and generator idempotency | unique `appointments (series_id, original_starts_at)` | existing |
| Generator work queue: series needing more occurrences | `appointment_series (generated_through)` partial | existing |
| A customer's recurring series | `appointment_series (business_id, customer_id)` live | existing |
| History of one record ("who changed this") | `audit_log (table_name, record_id, occurred_at DESC)` | existing |
| A tenant's recent activity | `audit_log (business_id, occurred_at DESC)` | existing |

```sql
-- additions
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;     -- lets the trigram index lead with business_id

CREATE INDEX ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (service_id)                 WHERE deleted_at IS NULL;

CREATE INDEX ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;
CREATE INDEX ON customers USING gin (business_id, full_name gin_trgm_ops)
  WHERE deleted_at IS NULL;                  -- full_name ILIKE '%ann%'

CREATE INDEX ON payments (created_at)
  WHERE status = 'pending' AND deleted_at IS NULL;
```

Notes on using them:

- **Availability queries must repeat the exclusion constraint's predicate.** Its GiST index is partial, so a query only uses it if it includes `status IN ('pending', 'confirmed') AND deleted_at IS NULL`, plus `practitioner_id = $1 AND tstzrange(starts_at, ends_at) && $2`. Otherwise Postgres falls back to the btree on `(practitioner_id, starts_at)`.
- **Tenant first.** Indexes lead with `business_id` where queries are tenant-wide (calendar, customer lookups). They don't where the leading column is already a globally unique id (`practitioner_id`, `customer_id`, `appointment_id`). The RLS `business_id` check then runs as a cheap filter on a handful of rows.
- **Foreign keys.** Postgres doesn't index referencing columns automatically. The composite FKs on `appointments`, `payments`, `practitioner_services`, `practitioner_working_hours` and the series-to-customer link are each covered by an index above or a primary key, so deleting a parent row, such as a purge, doesn't scan those child tables. Three FKs on `appointment_series` aren't covered: `practitioner_id`, `service_id` and `split_from_id`. The table is small relative to appointments and parent deletes are rare, so they're left unindexed. Add them if purging practitioners or services becomes slow.
- **Name search.** A trigram index makes `ILIKE '%term%'` fast. If you only need prefix search, a plain `(business_id, lower(full_name) text_pattern_ops)` index is smaller and cheaper to maintain.
- **Not indexed on purpose:**
  - `appointments.status` alone, because it has low selectivity. Status filters ride on top of the date-range indexes.
  - `audit_log.actor` and the `old_data`/`new_data` JSONB columns. Add them only if you start querying them, because the log is write-heavy.
  - Cancelled and completed appointments get no special index. Calendar queries filter them out of a date range, which is cheap.
- **Cost.** Every index slows writes, and `appointments` carries the most (the exclusion constraint, the series unique index, and four btrees). That's fine for a bookings workload. If write volume grows, the first candidate to drop is `appointments (service_id)`.
- **Check with data.** These are chosen from the expected queries, not from measurement. Before launch, run `EXPLAIN (ANALYZE, BUFFERS)` on the calendar, availability and customer search queries with realistic row counts, and drop any index nothing uses (`pg_stat_user_indexes.idx_scan = 0`).

## Rationale

- **Every table is scoped to a business.** `businesses` is the tenant root. Every other table, including the join table `practitioner_services` and the child table `practitioner_working_hours`, carries a `business_id` column. Parent tables expose `UNIQUE (business_id, id)`, and every child references them with composite FKs, so a row can never link to a parent in another business. The database enforces this, not just the app.
- **Row-level security as a second wall.** Each tenant table has a `tenant_isolation` policy keyed on `current_setting('app.business_id')`. The app sets it per transaction with `SET LOCAL`. `FORCE ROW LEVEL SECURITY` applies it to the table owner too. Superusers and roles with `BYPASSRLS` still skip it, so the app must connect as a normal role. Without the setting, queries error rather than leak, because `current_setting` fails when it's unset.
- **Connection pooling caveat.** `SET LOCAL` is transaction-scoped, so it works with transaction-mode poolers like PgBouncer. Plain `SET` does not, because the value would leak between tenants. The same goes for `app.actor`.
- **Tenant-first indexes.** Hot-path indexes lead with `business_id`, which matches both the RLS filter and typical queries.
- **Customers are per tenant, not global.** The same person booking at two businesses is two rows. Uniqueness on email and so on is per business. If you later want a shared customer identity or login, add a `users` table and link to it.
- **Cross-tenant jobs** (migrations, billing, support tooling, purges) need a separate privileged role that bypasses RLS. Keep it out of the request path.
- **Business users and roles** (who may log in as a given business) aren't modeled. If you add a `users` table, it needs a `business_id` or a membership table too.
- **Double-booking prevented in the DB.** The `EXCLUDE USING gist` constraint on `(practitioner_id, time range)` is race-free, unlike app-level checks. It applies only to active statuses on live rows, so cancelled or soft-deleted slots can be rebooked. It needs `btree_gist`.
- **`timestamptz` for instants, IANA timezone on the business.** Appointments are stored as absolute instants. Working hours are local `time` values interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price and currency snapshot on the appointment.** Later edits to a service's price don't rewrite history. `ends_at` is stored too (computed from `duration_minutes` at booking), which keeps the exclusion constraint simple and preserves history if durations change.
- **Money as integer cents.** This avoids float errors. Currency is stored alongside it.
- **`citext` for emails.** Uniqueness is case-insensitive. Multiple NULL emails are allowed, since Postgres treats NULLs as distinct in unique constraints.
- **Enum for status** is compact and validated. If statuses change often, swap for a lookup table.
- **Identity bigint keys** are simple and fast. Use UUIDs instead if IDs are exposed publicly.
- **Payments as an append-only ledger.** Each deposit, balance payment, and refund is its own row, and rows are never updated except to settle `status`. Net paid is derived (see `appointment_balances`), so there's no running total to drift out of sync.
- **Refunds are rows, not edits.** A refund has `kind = 'refund'` and a `refund_of_id` pointing at the original payment. A CHECK ties the two together, and a composite FK forces the refund onto the same appointment. Amounts are always positive, and `kind` gives the direction. Partial and multiple refunds work naturally.
- **Over-refunds aren't prevented by the schema.** Making sure refunds on a payment don't exceed its amount needs a trigger or a locked check (`SELECT ... FOR UPDATE` on the original payment) in the app. A plain CHECK can't see other rows.
- **Provider reconciliation and idempotency.** `UNIQUE (provider, provider_ref)` stops webhooks from double-recording an event. `idempotency_key` makes client retries safe. Card details are never stored, only provider references.
- **Deposit amount is snapshotted** from `services.deposit_cents` onto the appointment, like price, so later service edits don't change what a booked customer owes. A flat amount is used. If you want percentage deposits, compute it at booking time and store the result.
- **Cancellation policy isn't modeled.** Whether a deposit is refundable on cancel is decided in app logic, which then writes a refund row. Add a policy table if rules vary per business.

### Recurring appointments

- **Rule plus materialized occurrences.** `appointment_series` stores the rule (frequency, interval, weekdays, start date and time, end date or occurrence cap). Each occurrence is a real `appointments` row linked by `series_id`. The double-booking constraint, deposits and payments, the audit log and RLS all work per occurrence with no changes. An RRULE-only design (occurrences computed on read) would need all of that reinvented.
- **Rolling horizon.** Open-ended series ("every Tuesday") can't be fully materialized. A background job generates occurrences up to a horizon (say 90 days ahead) and advances `generated_through`. The partial index on `generated_through` is that job's work queue.
- **Idempotent generation.** The unique index on `(series_id, original_starts_at)` means re-running the generator can't duplicate an occurrence. It includes cancelled rows on purpose, so a cancelled occurrence isn't regenerated.
- **`original_starts_at` vs `starts_at`.** `original_starts_at` is the slot the rule produced and never changes. If one visit is moved, only `starts_at` and `ends_at` change, and the row stays tied to its place in the series. "This occurrence only" edits and cancellations are plain updates on the appointment.
- **Local time plus business timezone, so DST is handled.** The series stores `start_date` and `start_time` as local values. The generator converts each occurrence to `timestamptz` in `businesses.timezone`, so a 09:00 series stays at 09:00 across clock changes. A fixed UTC interval would drift by an hour. Monthly rules use the start date's day of month. What to do for months without that day (clamp to month end or skip) is generator logic, not schema.
- **Conflicts are skipped, not fatal.** If an occurrence collides with another booking, the exclusion constraint rejects that insert. The generator should catch it, skip that date and tell the user or practitioner. Skipped dates leave no row, so they're retried on the next run and may succeed if the conflict was cancelled. If you need a persistent record of skips, add a `series_skips` table.
- **"This and following" edits split the series.** Set `end_date` on the old series, create a new one with `split_from_id` pointing back, and regenerate the future occurrences. History keeps its original rule. "All occurrences" means updating the series and regenerating future, untouched occurrences. Which ones count as untouched is app logic, for example `starts_at = original_starts_at` and status `pending` or `confirmed`.
- **Series data is a snapshot.** The service duration is copied onto the series. Price and deposit are snapshotted per occurrence when it's generated, so later price changes affect only occurrences generated after the change. Each occurrence has its own deposit and payments. There's no series-level payment.
- **Deleting a series doesn't delete its occurrences.** That follows the soft-delete rules below. Soft-deleting or ending a series must also cancel or soft-delete its future appointments, in the same transaction.
- **Not modeled:** exceptions like "every weekday except holidays", RRULE features like "second Tuesday of the month", and series across multiple practitioners. Extend the rule columns or store an RFC 5545 `rrule` text column if you need them.

### Soft deletes

- **`deleted_at timestamptz` on every table, including join tables.** NULL means live. A timestamp tells you when, which a boolean doesn't. The `ON DELETE CASCADE` FKs remain, but they only fire on a real purge, not on a soft delete.
- **`is_active` and `deleted_at` mean different things.** `is_active` on practitioners and services is a reversible "not bookable right now" switch. `deleted_at` is "removed". History stays intact either way, since appointment FKs have no cascade.
- **Uniqueness applies to live rows only.** Email and slug uniqueness are partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted customer's email can be reused. Provider references and idempotency keys stay unique across deleted rows on purpose, since a replayed webhook shouldn't create a duplicate.
- **The double-booking constraint ignores deleted appointments**, and hot-path indexes are partial on live rows, so deleted data doesn't slow queries.
- **Join tables keep their composite primary key.** Removing and re-adding a pair means clearing `deleted_at` on the existing row, not inserting a new one. The audit log records the `soft_delete` and `restore`.
- **Not enforced by the database:**
  - Cascading a soft delete (deleting a practitioner doesn't touch their working hours or future appointments) is up to the app.
  - FKs don't check `deleted_at`, so a new appointment could point at a soft-deleted practitioner unless the app, or a trigger you add, prevents it.
  - Every read must filter `deleted_at IS NULL`. `appointment_balances` already does. If that's too error-prone, add a live-only view per table and query those.
- **Soft-deleting payments is a last resort.** A deleted payment drops out of the balance, which is rarely what you want for real money. Correct mistakes with a refund row. Reserve `deleted_at` here for erroneous `pending` rows.
- **No hard deletes from the app.** Revoking `DELETE` from the app role (commented at the end of the SQL) makes soft delete the only option. A real purge, such as GDPR erasure, runs under the privileged role. It is still logged, as a `delete` action.

### Audit log

- **One generic trigger, one table.** `audit_row()` fires after every insert, update and delete on every table and writes to `audit_log`. New tables get coverage by adding one entry to the list. It runs in the same transaction as the change, so a rolled-back change leaves no log entry, and there is no way to change data without logging it, short of disabling triggers.
- **Updates store only the changed columns**, in both `old_data` and `new_data`, so the log stays small. Inserts store the full new row and deletes the full old row. Updates that change nothing but `updated_at` are skipped.
- **Soft delete and restore are first-class actions.** The trigger spots `deleted_at` flipping and records `soft_delete` or `restore`, instead of a generic `update`. "Who deleted this customer and when" is a one-line query.
- **Who did it.** `actor` comes from `SET LOCAL app.actor` next to `app.business_id`. If the app doesn't set it, it's NULL. This is the main thing to wire up, since the database can't know your end user.
- **Append-only.** Triggers reject update, delete and truncate on `audit_log`. The app role gets `SELECT` only, and RLS limits it to its own tenant's entries. Writes go through a `SECURITY DEFINER` function, so the app role needs no insert rights. A superuser or table owner can still tamper, so ship the log to external storage if you need tamper-evidence.
- **No FK from the log to businesses.** The log survives a tenant purge. For the same reason `record_id` is text, which handles composite keys like `practitioner_services`.
- **Cost and scale.** Every write becomes two. For a bookings workload that's fine, but at high volume partition `audit_log` by `occurred_at` and drop or archive old partitions. Audit rows contain PII (names, emails, phone numbers), so erasure requests must cover the log too, which means the privileged role and a documented exception to the append-only rule.
- **Not captured:** reads, and changes made with triggers disabled (`session_replication_role = replica`). Restrict that setting to the privileged role.

### Not included (add as needed)

Time-off or blocked dates (`practitioner_time_off`), per-practitioner service price or duration overrides, multi-location, payouts and provider fees, tax, reminders, app users and roles, and an `updated_at` trigger (the audit trigger and soft-delete logic assume the app, or such a trigger, keeps `updated_at` current).

## Changelog

1. **Initial schema:** businesses, staff, services, customers, appointments, plus working hours and a staff-to-services join table.
2. **Payments:** deposits and refunds as an append-only `payments` ledger, with deposit amounts on services and appointments.
3. **Customer tagging:** `tags` and `customer_tags` tables.
4. **Multi-tenant:** `business_id` on every table, composite foreign keys, row-level security.
5. **Rename:** staff became practitioners everywhere.
6. **Soft deletes and audit log:** `deleted_at` on every table and a trigger-written `audit_log`.
7. **Tagging removed:** tags and customer tags dropped, along with their audit and security entries and rationale.
8. **Recurring appointments:** `appointment_series` plus `series_id` and `original_starts_at` on appointments.
9. **Indexes:** a section mapping query patterns to indexes, with five new ones.
