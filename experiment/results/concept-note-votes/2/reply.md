# Bookings app: Postgres schema

Multi-tenant: every table carries a `business_id` (only `businesses` itself uses its own `id`), and every foreign key between tenant tables is composite so a row can never point at another business's data. See Tenant isolation below. Requires `CREATE EXTENSION btree_gist;` (for the double-booking constraint) and `citext` (for emails). Recurring bookings are modelled as a series plus materialized appointments. Every table also has `deleted_at` (soft deletes) and changes are recorded in `audit_log`; see Soft deletes and Audit log below.

## Tenant isolation

Rules applied to every table:

- Every table except `businesses` has `business_id bigint NOT NULL REFERENCES businesses(id)`. That includes join tables (`practitioners_services`) and child tables (`practitioners_working_hours`).
- Every tenant table has `UNIQUE (business_id, id)`, and every FK between tenant tables is composite: `FOREIGN KEY (business_id, x_id) REFERENCES x (business_id, id)`. A row can't reference another business's row, even by mistake or by a forged id.
- Uniqueness is per business (`UNIQUE (business_id, name)` and similar). The two global uniques are `businesses.slug` and `payments (provider, provider_ref)`, because gateway ids are global.
- Indexes lead with `business_id`.

```sql
-- example: composite FK pattern
ALTER TABLE practitioners ADD CONSTRAINT practitioners_tenant_key UNIQUE (business_id, id);

ALTER TABLE appointments
  ADD FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners (business_id, id),
  ADD FOREIGN KEY (business_id, service_id)  REFERENCES services (business_id, id),
  ADD FOREIGN KEY (business_id, customer_id) REFERENCES customers (business_id, id);
```

Row-level security as a second layer, set per request or transaction with `SET LOCAL app.business_id = '42'`:

```sql
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON appointments
  USING      (business_id = current_setting('app.business_id')::bigint)
  WITH CHECK (business_id = current_setting('app.business_id')::bigint);
-- repeat for every table with a business_id column; the app role must not be a superuser or table owner
```

For `businesses` itself, the policy is `id = current_setting('app.business_id')::bigint`.

## Businesses and practitioners

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| name | text | not null |
| slug | citext | unique, used in public URLs |
| timezone | text | not null, IANA name, e.g. `Europe/London` |
| email | citext | |
| phone | text | |
| created_at | timestamptz | default `now()` |

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| active | boolean | default true |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id), target of composite FKs |

**practitioners_working_hours** (weekly availability)

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | not null, FK (business_id, practitioner_id) → practitioners (business_id, id), on delete cascade |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |

## Services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | default 0, check >= 0 |
| price_cents | integer | check >= 0 |
| currency | char(3) | default business currency, ISO 4217 |
| active | boolean | default true |
| | | UNIQUE (business_id, id) |

**practitioners_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id) |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id) |
| | | PK (practitioner_id, service_id) |

**customers**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business (partial, where not null) |
| phone | text | |
| notes | text | |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |

## Appointments

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id), not null |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id), not null |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | price snapshot at booking time |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |

Constraints and indexes:

```sql
-- no overlapping active bookings for one practitioner
ALTER TABLE appointments ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status = 'booked');

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at);
```

## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows (the occurrences). Occurrences are materialized, so the double-booking constraint, reminders, payments and reports work on them unchanged.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id), not null |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id), not null |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), not null |
| frequency | text | check in (`daily`,`weekly`,`monthly`) |
| interval_count | integer | default 1, check > 0 (every N days/weeks/months) |
| by_weekday | smallint[] | weekly only, ISO 1–7; null means the weekday of `starts_on` |
| starts_on | date | not null, first date in the business's local calendar |
| start_time | time | local wall-clock time, not null |
| until_on | date | end date, inclusive |
| max_count | integer | alternative end, check > 0 |
| generated_through | date | occurrences exist up to this date |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id); check `until_on IS NOT NULL OR max_count IS NOT NULL` (or cap by a horizon, see below) |

Changes to `appointments`:

```sql
ALTER TABLE appointments
  ADD COLUMN series_id bigint,
  ADD COLUMN occurrence_date date,            -- the date the rule produced, kept even if rescheduled
  ADD COLUMN is_exception boolean NOT NULL DEFAULT false,  -- edited individually, skip on series updates
  ADD FOREIGN KEY (business_id, series_id) REFERENCES appointment_series (business_id, id),
  ADD CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

CREATE UNIQUE INDEX appointments_series_occurrence
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;  -- makes generation idempotent
```

How it behaves:

- **Creating:** insert the series, then insert one appointment per occurrence up to a horizon (for example 12 months, or `until_on`). A nightly job extends `generated_through` for open-ended series using `INSERT ... ON CONFLICT DO NOTHING` on the unique index above.
- **DST-safe:** each occurrence is `(occurrence_date + start_time) AT TIME ZONE businesses.timezone`, so 09:00 stays 09:00 across clock changes. `ends_at` adds the service duration and `price_cents` is snapshotted per occurrence.
- **Conflicts:** the exclusion constraint rejects any occurrence that overlaps another booking. Insert each occurrence in its own savepoint, skip the ones that fail, and return the skipped dates to the user instead of failing the whole series.
- **One occurrence:** cancel or reschedule it directly and set `is_exception = true`. Its `occurrence_date` stays, so the generator doesn't recreate it.
- **This and following:** end the old series (`until_on` = day before), soft-delete or cancel future non-exception `booked` occurrences, and create a new series from that date.
- **Whole series:** set `deleted_at` on the series and cancel its future `booked` occurrences. Past occurrences are untouched.
- **Payments:** a deposit attaches to an occurrence (or only the first one) via `appointment_id` as before. The series has no money of its own.
- **Tenant isolation, soft deletes and audit:** the series table has `business_id`, RLS, `deleted_at` and the audit trigger like every other table.

## Payments (deposits and refunds)

Add a deposit amount to the catalog and snapshot it on the appointment:

```sql
ALTER TABLE services     ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0);
ALTER TABLE appointments ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0);
```

**payments** (append-only ledger: a deposit is one row, each refund is another row)

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| appointment_id | bigint | FK (business_id, appointment_id) → appointments (business_id, id), not null, on delete restrict |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), not null |
| kind | text | check in (`deposit`,`refund`) |
| amount_cents | integer | check > 0, always positive; `kind` gives the direction |
| currency | char(3) | not null, ISO 4217 |
| status | text | check in (`pending`,`succeeded`,`failed`), default `pending` |
| provider | text | e.g. `stripe` |
| provider_ref | text | gateway charge or refund id, unique with `provider` |
| refund_of_id | bigint | FK (business_id, refund_of_id) → payments (business_id, id); required for refunds, null for deposits |
| reason | text | refund reason |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |

Constraints and indexes:

```sql
ALTER TABLE payments ADD CONSTRAINT refund_links_deposit CHECK (
  (kind = 'refund' AND refund_of_id IS NOT NULL) OR
  (kind = 'deposit' AND refund_of_id IS NULL)
);
CREATE UNIQUE INDEX ON payments (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;
```

Rules to enforce in a trigger or in the transaction that inserts a refund:

- The refunded deposit must be `succeeded`, and the refund must belong to the same appointment.
- The sum of non-failed refunds for a deposit must not exceed that deposit's `amount_cents`. Lock the deposit row (`SELECT ... FOR UPDATE`) first so concurrent refunds can't over-refund.

Net paid for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded'
GROUP BY appointment_id;
```

## Indexes

Every index leads with `business_id` (tenant scoping, see Tenant isolation) and is partial on `deleted_at IS NULL` where the query only wants live rows. Indexes already defined in the sections above are marked "defined".

| Query pattern | Index | Notes |
|---|---|---|
| Public page lookup by slug | `businesses (slug) WHERE deleted_at IS NULL` | defined (Soft deletes), unique |
| Calendar: one practitioner's day or week | `appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL` | new; the exclusion constraint's gist index also serves overlap checks, but not range scans ordered by time |
| Business-wide schedule for a date range | `appointments (business_id, starts_at)` | defined |
| Customer history and upcoming bookings | `appointments (business_id, customer_id, starts_at)` | defined |
| Double-booking and availability overlap check | gist index behind `no_double_booking` | defined, created by the constraint |
| Reminders: upcoming `booked` appointments | `appointments (starts_at) WHERE status = 'booked' AND deleted_at IS NULL` | new; cross-tenant job, so no `business_id` lead; small because only future live bookings matter in practice |
| Practitioner availability | `practitioners_working_hours (business_id, practitioner_id, weekday)` | new |
| Who can perform a service | `practitioners_services (business_id, service_id) WHERE deleted_at IS NULL` | new; the pair unique index covers the practitioner-first direction |
| Customer search by email or phone | `customers (business_id, email)` unique partial | defined (Soft deletes); add `customers (business_id, phone)` |
| Customer search by name | `customers (business_id, lower(name) text_pattern_ops)` | new, prefix search; use `pg_trgm` GIN instead for contains-search |
| Series generation and edits | `appointments (series_id, occurrence_date)` unique partial | defined; also finds a series' future occurrences |
| Series due for extension | `appointment_series (generated_through) WHERE deleted_at IS NULL AND (until_on IS NULL OR generated_through < until_on)` | new; the nightly job |
| Payments for an appointment | `payments (business_id, appointment_id)` | defined |
| Refunds of a deposit | `payments (refund_of_id) WHERE refund_of_id IS NOT NULL` | defined |
| Webhook idempotency | `payments (provider, provider_ref)` unique partial | defined |
| Audit trail for a row, a tenant or an actor | three `audit_log` indexes | defined (Audit log) |

```sql
CREATE INDEX appointments_practitioner_day
  ON appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX appointments_reminders
  ON appointments (starts_at) WHERE status = 'booked' AND deleted_at IS NULL;
CREATE INDEX working_hours_lookup
  ON practitioners_working_hours (business_id, practitioner_id, weekday);
CREATE INDEX practitioners_services_by_service
  ON practitioners_services (business_id, service_id) WHERE deleted_at IS NULL;
CREATE INDEX customers_phone ON customers (business_id, phone) WHERE deleted_at IS NULL;
CREATE INDEX customers_name  ON customers (business_id, lower(name) text_pattern_ops) WHERE deleted_at IS NULL;
CREATE INDEX series_due
  ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND (until_on IS NULL OR generated_through < until_on);
```

Notes:

- **Replace, don't stack:** once the partial `appointments_practitioner_day` exists, drop nothing, but skip any extra `practitioner_id`-only index; foreign key columns are covered by composite indexes that lead with `business_id`.
- **Not indexed on purpose:** `status` alone (low selectivity) and `audit_log.txid` (query by `row_id` or time instead). Add them if a real query needs them.
- **Check with `EXPLAIN`** on production-sized data before adding more; each index slows writes on the busiest table.

## Soft deletes

Every table gets a `deleted_at` column. `NULL` means live; a timestamp means deleted. Rows are never physically removed in normal operation.

```sql
-- repeat for every table: businesses, practitioners, practitioners_working_hours, services,
-- practitioners_services, customers, appointments, payments
ALTER TABLE customers ADD COLUMN deleted_at timestamptz;
ALTER TABLE customers ADD COLUMN deleted_by bigint;  -- practitioner id, optional
```

Changes this forces on the schema above:

- **Uniques become partial**, so a deleted row doesn't block reuse of its name or email:

  ```sql
  -- was UNIQUE (business_id, name) etc.
  CREATE UNIQUE INDEX customers_email_live   ON customers (business_id, email)      WHERE deleted_at IS NULL AND email IS NOT NULL;
  CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;
  CREATE UNIQUE INDEX businesses_slug_live   ON businesses (slug)                   WHERE deleted_at IS NULL;
  ```

  Keep `UNIQUE (business_id, id)`: composite FKs need it, and ids are never reused.
- **Join table** (`practitioners_services`): the composite PK would block re-adding after removal. Replace it with a surrogate `id` PK plus a partial unique index on the pair `WHERE deleted_at IS NULL`.
- **Double-booking** only counts live bookings: change the exclusion constraint's `WHERE` to `status = 'booked' AND deleted_at IS NULL`.
- **Payments** are a ledger. Add `deleted_at` for consistency, but prefer a `failed` status or an offsetting refund; exclude deleted rows from the net-paid query with `AND deleted_at IS NULL`.
- **Hard deletes are blocked.** A `BEFORE DELETE` trigger turns `DELETE` into a soft delete:

  ```sql
  CREATE FUNCTION soft_delete_instead() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE ctid = $1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      USING OLD.ctid;
    RETURN NULL;  -- cancel the physical delete
  END $$;

  CREATE TRIGGER customers_soft_delete BEFORE DELETE ON customers
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL) EXECUTE FUNCTION soft_delete_instead();
  ```

  Rows already soft-deleted can still be purged by a retention job that disables the trigger (`SET session_replication_role = replica` as a privileged role).
- **`ON DELETE CASCADE` no longer fires**, because nothing is physically deleted. Cascade in the app or a trigger: deleting a customer is left to the app. Appointments are left alone (history), and `ON DELETE RESTRICT` stays as a backstop.
- **Live rows must not point at deleted parents.** Composite FKs still resolve (the parent row exists), so enforce this on insert and update with a trigger or in the app.
- **Reads** use views so queries can't forget the filter:

  ```sql
  CREATE VIEW customers_live WITH (security_invoker = true) AS
    SELECT * FROM customers WHERE deleted_at IS NULL;
  ```

  Restore with `UPDATE ... SET deleted_at = NULL, deleted_by = NULL`; a restore fails if it would collide with a live unique.

## Audit log

One append-only table records every insert, update, soft delete, restore and hard delete on every table, written by a trigger so no code path can skip it.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | tenant of the changed row; null only for changes to `businesses` made outside a tenant (use the row's own id otherwise) |
| table_name | text | not null |
| row_id | bigint | PK of the changed row, null for join tables without a surrogate id |
| action | text | check in (`insert`,`update`,`soft_delete`,`restore`,`delete`) |
| old_data | jsonb | null on insert |
| new_data | jsonb | null on delete |
| changed_fields | text[] | column names that differ, for updates |
| actor_id | bigint | practitioner id from `app.actor_id`, null for system jobs |
| actor_ip / request_id | inet / text | optional, from `app.request_id` |
| txid | bigint | `txid_current()`, groups changes made in one transaction |
| occurred_at | timestamptz | default `clock_timestamp()` |

```sql
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint,
  table_name     text   NOT NULL,
  row_id         bigint,
  action         text   NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data       jsonb,
  new_data       jsonb,
  changed_fields text[],
  actor_id       bigint,
  request_id     text,
  txid           bigint NOT NULL DEFAULT txid_current(),
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON audit_log (business_id, table_name, row_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, actor_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;

  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;  -- no-op update

  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data, changed_fields, actor_id, request_id)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint ELSE (r->>'business_id')::bigint END,
    TG_TABLE_NAME,
    (r->>'id')::bigint,
    act, o, n,
    CASE WHEN TG_OP = 'UPDATE' THEN
      ARRAY(SELECT key FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM n->key) END,
    NULLIF(current_setting('app.actor_id', true), '')::bigint,
    NULLIF(current_setting('app.request_id', true), '')
  );
  RETURN NULL;
END $$;

-- attach to every table (AFTER, so it sees the final row, including the soft-delete conversion)
CREATE TRIGGER customers_audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row();
```

Protect the log:

```sql
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::bigint);
-- inserts come from the SECURITY DEFINER trigger, so the app role needs no INSERT policy
```

Per request, set the actor along with the tenant: `SET LOCAL app.business_id = '42'; SET LOCAL app.actor_id = '7';`.

Notes:

- Triggers fire on the soft-delete `UPDATE`, so a soft delete shows as `soft_delete` and a purge by the retention job shows as `delete`.
- Sensitive columns (for example customer `notes`) are copied into `old_data` and `new_data`. Strip or hash them in the function if the log has a wider audience than the table.
- The log grows fast. Partition by `occurred_at` (monthly) once it is large, and archive old partitions rather than deleting rows.
- Reads of data are not logged, only changes.

## Rationale

- **Tenant scoping:** `business_id` on every table, composite FKs everywhere, and RLS on top. The database rejects cross-tenant references, so a bug in app code can't leak or mix data. The cost is one extra column per table and a `(business_id, id)` unique index on each parent.
- **Double-booking is enforced by the database:** the exclusion constraint on `tstzrange` is race-free, unlike an app-level check. It applies only to `booked` rows, so cancelled slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC and rendered in the business's zone. Working hours are local `time` values, so they stay correct across DST.
- **Price and duration snapshot:** `ends_at` and `price_cents` are stored on the appointment, so later edits to a service don't rewrite history.
- **`practitioners_services` join table:** models many-to-many skills without duplicating services per person.
- **Customers per business:** the same person at two businesses is two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need one login.
- **Soft state over deletes:** `deleted_at` on every table, partial unique indexes, and a trigger that rewrites `DELETE` into a soft delete, so history survives and mistakes are reversible. `active` flags and `status` still carry business meaning; use `on delete restrict` on appointment FKs.
- **Audit by trigger:** one append-only `audit_log` with before and after JSON, written by the database so no code path can skip it, and scoped by tenant with RLS.
- **Payments are a ledger:** deposits and refunds are separate rows linked by `refund_of_id`, so history is never edited and partial or multiple refunds work. Amounts are positive and `kind` sets the sign. The gateway reference is unique, which makes webhook retries idempotent.
- **Recurrence is materialized:** a series row holds the rule and real appointment rows hold the occurrences, so the exclusion constraint catches conflicts and nothing else needs to know about recurrence. The unique `(series_id, occurrence_date)` index makes extending a series safe to re-run.
- **Not covered yet:** time off or holidays (add `practitioners_time_off`), balance payments beyond the deposit, payouts, and multi-location businesses.

## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, with a double-booking exclusion constraint.
2. Payments: `payments` ledger for deposits and refunds, plus `deposit_cents` on services and appointments.
3. Customer tags: added, then removed in step 7. Tags are not part of the design.
4. Multi-tenant: `business_id` on every table, composite FKs, row-level security.
5. Renamed staff to practitioners everywhere.
6. Soft deletes on every table, plus an `audit_log`.
7. Dropped the tagging system (see step 3).
8. Recurring appointments: `appointment_series` plus materialized occurrences.
9. Indexes section mapping query patterns to indexes.
