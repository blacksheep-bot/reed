# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a business. `businesses` is the tenant root, and all other tables carry `business_id NOT NULL` with row-level security enforcing it. Tables: `businesses`, `practitioners`, `services`, `practitioners_services`, `practitioners_working_hours`, `customers`, `appointments`, `appointment_series` (recurring bookings), plus `payments`, `refunds`, and an append-only `audit_log`. Every table also has a `deleted_at` column for soft deletes (see the soft deletes section).

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | `default gen_random_uuid()` |
| name | text NOT NULL | |
| slug | citext NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz NOT NULL | `default now()` |
| deleted_at | timestamptz | soft delete |

## practitioners, services, practitioners_services, practitioners_working_hours

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in ('owner','manager','provider') |
| is_active | boolean NOT NULL | default true |
| created_at | timestamptz NOT NULL | |
| | | UNIQUE (business_id, id) for composite FKs |

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, CHECK >= 0 |
| price_cents | integer NOT NULL | CHECK >= 0 |
| deposit_cents | integer NOT NULL | default 0, CHECK between 0 and price_cents; deposit required to book |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |

**practitioners_services** (which practitioners can perform which service)

| Column | Type | Notes |
|---|---|---|
| practitioner_id | uuid NOT NULL | PK (practitioner_id, service_id) |
| service_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to practitioners and services |

**practitioners_working_hours**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id, practitioner_id | uuid NOT NULL | composite FK to practitioners |
| weekday | smallint NOT NULL | CHECK 0–6 (0 = Sunday) |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

## customers and appointments

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| created_at | timestamptz NOT NULL | |

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) for composite FKs from payments |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK → services |
| customer_id | uuid NOT NULL | composite FK → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at |
| status | text NOT NULL | CHECK in ('pending','confirmed','completed','cancelled','no_show'); default 'confirmed' |
| price_cents | integer NOT NULL | snapshot of price at booking time |
| deposit_cents | integer NOT NULL | snapshot of required deposit |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL | |

Key constraint and indexes:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC);
```

## Recurring appointments

A recurring booking is a **series** (the rule) that is **materialized** into ordinary `appointments` rows, one per occurrence. Each occurrence is a real row, so the overlap constraint, payments, reminders, cancellation and reporting all work unchanged. The series only stores the rule and how far it has been generated.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| practitioner_id, service_id, customer_id | uuid NOT NULL | composite FKs, as on `appointments` |
| frequency | text NOT NULL | CHECK in ('daily','weekly','monthly') |
| interval_count | integer NOT NULL | default 1, CHECK > 0 (every 2 weeks = `weekly`, 2) |
| by_weekday | smallint[] | weekly only; 0–6 (0 = Sunday); null means the weekday of `start_date` |
| start_date | date NOT NULL | first occurrence, local to business timezone |
| start_time | time NOT NULL | wall-clock time in business timezone |
| until_date | date | last possible date |
| occurrence_count | integer | CHECK > 0 |
| materialized_through | date | latest date already generated |
| notes | text | copied to each occurrence |
| created_at / updated_at / deleted_at | timestamptz | |

Constraints: `CHECK (until_date IS NOT NULL OR occurrence_count IS NOT NULL)`, so every series is bounded. `CHECK (until_date IS NULL OR until_date >= start_date)`. `CHECK (by_weekday IS NULL OR frequency = 'weekly')`. Monthly repeats on the day of month of `start_date`. Months without that day (such as the 31st) are skipped by the generator, or clamped to the last day if you prefer.

**Changes to appointments**

```sql
ALTER TABLE appointments
  ADD COLUMN series_id uuid,
  ADD COLUMN occurrence_date date,  -- the local date this occurrence was generated for
  ADD CONSTRAINT appointments_series_fk FOREIGN KEY (business_id, series_id)
    REFERENCES appointment_series (business_id, id),
  ADD CONSTRAINT series_cols_together CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence, even after it is cancelled or moved, so the generator never recreates it
CREATE UNIQUE INDEX appointments_series_occurrence
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;
```

**Materializing.** A job generates occurrences up to a rolling horizon (say 6 months ahead), and also runs at creation. It inserts with `ON CONFLICT DO NOTHING`, which covers both the unique index (already generated) and the exclusion constraint (practitioner busy). Compare expected and inserted rows to report skipped dates to the user.

```sql
-- app computes (occurrence_date, starts_at, ends_at) in the business timezone, e.g.
--   (d + start_time) AT TIME ZONE businesses.timezone
INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id, starts_at, ends_at,
                          price_cents, deposit_cents, currency, series_id, occurrence_date)
SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id, o.starts_at, o.ends_at,
       sv.price_cents, sv.deposit_cents, sv.currency, s.id, o.occurrence_date
FROM appointment_series s
JOIN services sv ON sv.business_id = s.business_id AND sv.id = s.service_id
CROSS JOIN LATERAL unnest($1::date[], $2::timestamptz[], $3::timestamptz[])
     AS o(occurrence_date, starts_at, ends_at)
WHERE s.id = $4
ON CONFLICT DO NOTHING
RETURNING id, occurrence_date;
UPDATE appointment_series SET materialized_through = $5 WHERE id = $4;
```

**Editing and cancelling**

- **One occurrence:** edit or cancel that appointment row. Its `(series_id, occurrence_date)` stays, so it is not regenerated. Moving it keeps the original `occurrence_date`.
- **This and following:** set `until_date` on the old series to the day before. Cancel its later live occurrences. Create a new series from that date with the changes.
- **Whole series:** soft-delete the series and cancel its future `pending`/`confirmed` occurrences. Past ones stay as history.
- Deposits are per occurrence: each appointment snapshots its own price and deposit. Whether to charge the first only or every occurrence is app policy.

## payments and refunds

Deposits are taken when booking. `services.deposit_cents` sets the amount, and `appointments.deposit_cents` snapshots it. Money movement is kept in two tables. Neither is overwritten after settling: a refund is a new row.

**payments** (money taken from a customer)

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| appointment_id | uuid NOT NULL | composite FK (business_id, appointment_id) → appointments |
| customer_id | uuid NOT NULL | composite FK → customers |
| kind | text NOT NULL | CHECK in ('deposit','balance'); default 'deposit' |
| amount_cents | integer NOT NULL | CHECK > 0 |
| currency | char(3) NOT NULL | |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed','cancelled') |
| provider | text NOT NULL | e.g. `stripe` |
| provider_payment_id | text NOT NULL | UNIQUE (provider, provider_payment_id) |
| idempotency_key | text | UNIQUE (business_id, idempotency_key) |
| paid_at | timestamptz | set when status becomes succeeded |
| created_at / updated_at | timestamptz NOT NULL | |

**refunds**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| payment_id | uuid NOT NULL | composite FK (business_id, payment_id) → payments |
| amount_cents | integer NOT NULL | CHECK > 0; partial refunds allowed |
| reason | text | e.g. cancelled by customer, cancelled by business |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed') |
| provider_refund_id | text | UNIQUE (provider_refund_id) where not null |
| created_by | uuid | practitioner who issued it; composite FK → practitioners |
| created_at / processed_at | timestamptz | |

A refund can't exceed what was paid. A trigger checks this on insert and update, locking the payment row so concurrent refunds can't over-refund:

```sql
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  SELECT amount_cents INTO paid FROM payments
    WHERE id = NEW.payment_id AND business_id = NEW.business_id AND status = 'succeeded' FOR UPDATE;
  IF paid IS NULL THEN RAISE EXCEPTION 'payment not succeeded'; END IF;
  SELECT COALESCE(SUM(amount_cents),0) INTO refunded FROM refunds
    WHERE payment_id = NEW.payment_id AND business_id = NEW.business_id AND status IN ('pending','succeeded')
      AND id <> NEW.id;
  IF refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_total BEFORE INSERT OR UPDATE OF amount_cents, status ON refunds
  FOR EACH ROW WHEN (NEW.status IN ('pending','succeeded'))
  EXECUTE FUNCTION check_refund_total();
```

Net paid per appointment:

```sql
SELECT p.appointment_id,
       SUM(p.amount_cents) - COALESCE(SUM(r.refunded),0) AS net_cents
FROM payments p
LEFT JOIN (SELECT payment_id, SUM(amount_cents) refunded FROM refunds
           WHERE status = 'succeeded' GROUP BY payment_id) r ON r.payment_id = p.id
WHERE p.status = 'succeeded'
GROUP BY p.appointment_id;
```

Refund policy (for example, a full refund only if cancelled 24 hours or more ahead) belongs in app code. The schema records what happened.

## Enforcing tenant scope (row-level security)

`business_id` columns and composite FKs stop cross-tenant references. RLS stops cross-tenant reads and writes. The app sets the tenant once per transaction, and the policy filters every query:

```sql
-- app runs: SELECT set_config('app.business_id', '<uuid>', true);  -- per transaction
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['practitioners','services','practitioners_services','practitioners_working_hours',
      'customers','appointments','appointment_series','payments','refunds']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (business_id = current_setting('app.business_id')::uuid)
      WITH CHECK (business_id = current_setting('app.business_id')::uuid)$p$, t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id')::uuid);
```

- `audit_log` has its own select and insert policies (see the soft deletes and audit section).
- The app must connect as a role that is not the table owner and lacks `BYPASSRLS`. `FORCE` covers the owner case.
- Unset `app.business_id` raises an error, so a missing tenant fails closed.
- Public booking pages look the business up by `slug` before setting the tenant. Use a `SECURITY DEFINER` function for that one lookup, or a separate narrow policy.
- Provider webhooks arrive with only `provider_payment_id`. Look the payment up through a similar definer function to get its `business_id`, then set the tenant.

## Soft deletes and audit log

**Soft deletes.** Every table, including the join tables, gets `deleted_at timestamptz` (null = live). The app never issues `DELETE`. It sets `deleted_at` and filters on `deleted_at IS NULL`. Soft-deleted parents stay in place, so composite FKs and history (past appointments, payments) stay valid.

```sql
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','practitioners_services',
      'practitioners_working_hours','customers','appointments','appointment_series','payments','refunds']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS deleted_at timestamptz', t);
  END LOOP;
END $$;

-- Hard deletes are for a maintenance role only (retention purges, erasure requests)
REVOKE DELETE ON ALL TABLES IN SCHEMA public FROM app_role;
```

Changes to existing constraints so deleted rows don't block live ones:

```sql
-- Uniqueness applies to live rows only (repeat for practitioners email and businesses slug)
ALTER TABLE customers DROP CONSTRAINT customers_business_id_email_key;
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- A deleted appointment frees its slot
ALTER TABLE appointments DROP CONSTRAINT no_practitioner_overlap;
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (practitioner_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
  WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL);
```

- Keep `payments.provider_payment_id`, `payments.idempotency_key` and `refunds.provider_refund_id` unique across deleted rows too. Webhook idempotency must not depend on liveness.
- Cascades are explicit. Deleting a practitioner, service or customer should not touch past appointments.
- Add `deleted_at IS NULL` to the refund trigger's `payments` lookup if deleted payments shouldn't accept refunds.
- Add `WHERE deleted_at IS NULL` to hot indexes such as `appointments (business_id, starts_at)`.

**audit_log** (append-only record of every insert, update, soft delete, restore and hard delete)

| Column | Type | Notes |
|---|---|---|
| id | bigint PK | `generated always as identity` |
| occurred_at | timestamptz NOT NULL | `default now()` |
| business_id | uuid NOT NULL | tenant; for `businesses` rows it is the row's own `id`. Deliberately no FK, so the log outlives purged rows |
| table_name | text NOT NULL | |
| row_id | uuid | the row's `id`; null for join tables, whose key is in `old_data`/`new_data` |
| action | text NOT NULL | CHECK in ('insert','update','soft_delete','restore','hard_delete') |
| actor_id | uuid | practitioner from `app.actor_id`; null for system, webhook or migration changes |
| old_data, new_data | jsonb | full row before and after; null where not applicable |
| txid | bigint NOT NULL | `default txid_current()`, groups changes made in one transaction |

```sql
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id uuid NOT NULL,
  table_name  text NOT NULL,
  row_id      uuid,
  action      text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','hard_delete')),
  actor_id    uuid,
  old_data    jsonb,
  new_data    jsonb,
  txid        bigint NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, table_name, row_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE r jsonb; act text;
BEGIN
  IF TG_OP = 'INSERT' THEN act := 'insert'; r := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN act := 'hard_delete'; r := to_jsonb(OLD);
  ELSE
    r := to_jsonb(NEW);
    act := CASE WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'soft_delete'
                WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restore'
                ELSE 'update' END;
  END IF;
  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data)
  VALUES (COALESCE((r->>'business_id')::uuid, (r->>'id')::uuid),
          TG_TABLE_NAME, (r->>'id')::uuid, act,
          NULLIF(current_setting('app.actor_id', true), '')::uuid,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','practitioners_services',
      'practitioners_working_hours','customers','appointments','appointment_series','payments','refunds']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit_id', t);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I
                    FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION audit_row()', t || '_audit_u', t);
  END LOOP;
END $$;

-- Append-only and tenant-scoped: select and insert policies only, so updates and deletes are denied
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::uuid);
CREATE POLICY audit_write ON audit_log FOR INSERT
  WITH CHECK (business_id = current_setting('app.business_id')::uuid);
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role;
```

- Set the actor next to the tenant, once per transaction: `SELECT set_config('app.actor_id', '<practitioner uuid>', true);`.
- Triggers run in the same transaction as the change, so a rolled-back change leaves no log entry and a committed one always has one.
- The log holds copies of customer data (`email`, `phone`, `notes`). An erasure request must scrub `old_data`/`new_data` through a maintenance role, so plan retention and erasure for this table too.
- Expect growth on `appointments` and `payments`. Partition `audit_log` by month on `occurred_at` once it gets large.

## Indexes

Primary keys and `UNIQUE` constraints already create indexes (including `UNIQUE (business_id, id)`, the email and provider-id uniques, `appointments_series_occurrence` and the two `audit_log` indexes). The indexes below cover the main query patterns. Each leads with `business_id`, because every query is tenant-scoped by RLS, and is partial on `deleted_at IS NULL` so soft-deleted rows stay out of the hot paths.

| Query pattern | Index | Used by |
|---|---|---|
| Business calendar for a day or week | `appointments (business_id, starts_at)` | day/week view, "upcoming" lists |
| One practitioner's calendar | `appointments (business_id, practitioner_id, starts_at)` | practitioner schedule, availability search |
| Customer history | `appointments (business_id, customer_id, starts_at DESC)` | customer profile, rebooking |
| Overlap check and free slots | the `no_practitioner_overlap` GiST index | double-booking check, busy ranges |
| Reminder and no-show jobs | `appointments (starts_at) WHERE status IN ('pending','confirmed') AND deleted_at IS NULL` | cross-tenant background jobs |
| Occurrences of a series | `appointments_series_occurrence` | cancel/edit "this and following", generator |
| Series needing more occurrences | `appointment_series (materialized_through) WHERE deleted_at IS NULL` | materializing job |
| Practitioner's working hours | `practitioners_working_hours (business_id, practitioner_id, weekday)` | availability search |
| Who can perform a service | `practitioners_services (business_id, service_id, practitioner_id)` | booking page (the PK covers practitioner → services) |
| Bookable services | `services (business_id) WHERE is_active AND deleted_at IS NULL` | booking page menu |
| Payments for an appointment or customer | `payments (business_id, appointment_id)`, `payments (business_id, customer_id, created_at DESC)` | net-paid query, customer ledger |
| Stale pending payments | `payments (created_at) WHERE status = 'pending'` | expiry job |
| Refunds for a payment | `refunds (business_id, payment_id)` | refund trigger, net-paid query |
| Customer search by name | `customers USING gin (business_id, name gin_trgm_ops)` | type-ahead search |

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;  -- lets business_id sit in the GIN index

-- Replaces the plain appointments indexes from the appointments section
CREATE INDEX appointments_by_business_time ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_by_practitioner_time ON appointments (business_id, practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_by_customer_time ON appointments (business_id, customer_id, starts_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_reminders ON appointments (starts_at)
  WHERE status IN ('pending','confirmed') AND deleted_at IS NULL;

CREATE INDEX series_to_materialize ON appointment_series (materialized_through)
  WHERE deleted_at IS NULL;

CREATE INDEX working_hours_lookup ON practitioners_working_hours (business_id, practitioner_id, weekday)
  WHERE deleted_at IS NULL;
CREATE INDEX practitioners_services_by_service ON practitioners_services (business_id, service_id, practitioner_id)
  WHERE deleted_at IS NULL;
CREATE INDEX services_bookable ON services (business_id)
  WHERE is_active AND deleted_at IS NULL;

CREATE INDEX payments_by_appointment ON payments (business_id, appointment_id);
CREATE INDEX payments_by_customer ON payments (business_id, customer_id, created_at DESC);
CREATE INDEX payments_pending ON payments (created_at) WHERE status = 'pending';
CREATE INDEX refunds_by_payment ON refunds (business_id, payment_id);

CREATE INDEX customers_name_trgm ON customers USING gin (business_id, name gin_trgm_ops)
  WHERE deleted_at IS NULL;
```

- **Availability search** for a practitioner and day reads working hours, then the practitioner's live appointments in that window (`appointments_by_practitioner_time`), and subtracts the busy ranges. The GiST index backs the overlap check on insert.
- **Payments and refunds indexes are not partial.** Payment history and webhook idempotency must not depend on `deleted_at`.
- **Cross-tenant jobs** (`appointments_reminders`, `series_to_materialize`, `payments_pending`) don't lead with `business_id`. They run as a maintenance role that can bypass RLS, or loop per tenant after setting `app.business_id`.
- **Foreign keys aren't indexed automatically in Postgres.** The `service_id` and `practitioner_id` FKs on `appointments` rely on the indexes above for parent-side checks. Add `appointments (business_id, service_id)` only if hard deletes of services (retention purges) become slow.
- **Check before adding more.** Each index slows writes on `appointments` and `payments`. Verify with `EXPLAIN (ANALYZE, BUFFERS)` on real data and drop any index with no scans in `pg_stat_user_indexes`.

## Rationale

- **Tenant isolation:** `business_id` is on every table, and child tables use composite FKs like `(business_id, practitioner_id)`. A row can't reference a practitioner, service or customer from a different business. It also makes row-level security simple.
- **No double booking in the database:** the exclusion constraint on `practitioner_id` plus a time range rejects overlapping active appointments, even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **timestamptz for instants, `time` for working hours:** appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled correctly.
- **Stored `ends_at`:** it is computed from duration (plus any buffer) at booking time. Later service edits don't move existing appointments, and range queries stay simple.
- **Price snapshot:** changing a service's price doesn't rewrite history.
- **Money as integer cents plus currency:** no float rounding.
- **UUID keys:** safe to expose in URLs and APIs. Swap to `bigint generated always as identity` if you prefer smaller indexes.
- **citext emails:** case-insensitive uniqueness without lowercasing in app code.
- **Customers per business:** the same person at two businesses gets two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need logins.
- **Recurring series are materialized:** each occurrence is a normal `appointments` row, so the overlap constraint, payments and cancellations need no special cases. The series stores only the rule. Local date plus `start_time` is converted in the business timezone, so a 9:00 weekly slot stays 9:00 across DST. A unique `(series_id, occurrence_date)` stops regeneration of cancelled or moved occurrences.
- **Payments are separate tables:** `payments` and `refunds` are append-only ledgers rather than columns on `appointments`. Partial and multiple refunds work, and each provider event keeps its own row. Money stays in integer cents, and the provider ID is unique to make webhooks idempotent.
- **Soft deletes plus audit log:** `deleted_at` keeps history and FKs intact, and uniqueness and the overlap constraint ignore deleted rows. Trigger-based auditing captures every writer, including webhooks and scripts, in the same transaction. The log has no FK to the data, so purges don't erase the history.
- **Not included (add as needed):** time off and holidays (`practitioners_time_off`), reminders and notifications, service categories, multiple locations.

## Changelog

- Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments.
- Added payments: deposits and refunds.
- Added customer tagging (`tags`, `customer_tags`). Later removed at your request and not in the design now.
- Renamed staff to practitioners everywhere.
- Multi-tenant pass: `business_id` and composite FKs on all tables, plus RLS policies.
- Soft deletes and an audit log.
- Recurring appointments (`appointment_series`).
- Index pass for the main query patterns.
