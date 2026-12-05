# Bookings app: Postgres schema

Multi-tenant: `businesses` is the tenant root, and every other table carries a `business_id NOT NULL`. Every foreign key between tenant tables is composite `(business_id, id)`, so a row can never reference another business's data. Uses `uuid` keys, `timestamptz` for instants, and an exclusion constraint to prevent double-booking, and recurring appointments via a series table. Every table is soft-deleted (`deleted_at`) and every change is recorded in an `audit_log` table (see the last-but-one section).

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails
```

## Businesses and practitioners

**businesses**

| column | type | notes |
|---|---|---|
| id | uuid PK | default `gen_random_uuid()` |
| name | text NOT NULL | |
| slug | text NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| address | jsonb | |
| created_at, updated_at | timestamptz NOT NULL | default `now()` |

**practitioners**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in (`owner`,`manager`,`provider`) |
| is_active | boolean NOT NULL | default true |
| created_at, updated_at | timestamptz NOT NULL | |

Also `UNIQUE (business_id, id)` so child tables can use a composite FK that enforces same-business.

**practitioner_working_hours** (weekly recurring availability)

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners, ON DELETE CASCADE |
| weekday | smallint NOT NULL | CHECK 0–6 |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

**practitioner_time_off**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners, ON DELETE CASCADE |
| period | tstzrange NOT NULL | |
| reason | text | |

## Services and customers

**services**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, cleanup time after |
| price_cents | integer NOT NULL | CHECK >= 0 |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |
| created_at, updated_at | timestamptz NOT NULL | |

**practitioner_services** (who can perform what; many-to-many)

| column | type | notes |
|---|---|---|
| business_id | uuid NOT NULL | |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK (business_id, service_id) → services |
| price_cents_override | integer | null = use service price |
| | | PRIMARY KEY (practitioner_id, service_id); both FKs share `business_id`, so cross-business pairings are impossible |

**customers**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean NOT NULL | default false |
| created_at, updated_at | timestamptz NOT NULL | |

## Appointments

**appointments**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | UNIQUE (business_id, id) |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK (business_id, service_id) → services |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at; snapshot of duration + buffer |
| status | text NOT NULL | CHECK in (`pending`,`confirmed`,`completed`,`cancelled`,`no_show`); default `confirmed` |
| price_cents | integer NOT NULL | snapshot at booking time |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| cancellation_reason | text | |
| created_at, updated_at | timestamptz NOT NULL | |

No double-booking a practitioner:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));
```

Indexes: see the Indexes section.

## Payments (deposits and refunds)

One ledger table: money in is a `deposit` (or `balance`) row, money back is a `refund` row pointing at the payment it reverses. Nothing is updated in place, so the history stays auditable.

**appointments**: add two columns

| column | type | notes |
|---|---|---|
| deposit_cents | integer NOT NULL | default 0, CHECK >= 0 and <= price_cents; amount required to confirm |
| payment_status | text NOT NULL | CHECK in (`unpaid`,`deposit_paid`,`paid`,`partially_refunded`,`refunded`); denormalised from the ledger, default `unpaid` |

**payments**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | UNIQUE (business_id, id) |
| appointment_id | uuid NOT NULL | composite FK (business_id, appointment_id) → appointments (add `UNIQUE (business_id, id)` there) |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers |
| kind | text NOT NULL | CHECK in (`deposit`,`balance`,`refund`) |
| refund_of | uuid | composite FK (business_id, refund_of) → payments (add `UNIQUE (business_id, id)`); required when kind = `refund`, null otherwise |
| amount_cents | integer NOT NULL | CHECK > 0; always positive, `kind` gives the direction |
| currency | char(3) NOT NULL | must match the appointment |
| status | text NOT NULL | CHECK in (`pending`,`succeeded`,`failed`,`cancelled`) |
| provider | text NOT NULL | e.g. `stripe` |
| provider_payment_id | text | gateway charge/intent or refund id; UNIQUE (provider, provider_payment_id) |
| idempotency_key | text NOT NULL | UNIQUE (business_id, idempotency_key); stops a retried request from charging or refunding twice |
| failure_reason | text | |
| refund_reason | text | |
| created_at, updated_at | timestamptz NOT NULL | |

```sql
ALTER TABLE payments ADD CONSTRAINT refund_link CHECK (
  (kind = 'refund') = (refund_of IS NOT NULL)
);
```

Rule enforced in the app inside a transaction (lock the original payment row first): the sum of `succeeded` refunds for a payment must not exceed its `amount_cents`.

Typical flow:
1. Booking creates the appointment as `pending` with `deposit_cents` set, plus a `pending` deposit row.
2. The gateway webhook marks it `succeeded`. The appointment becomes `confirmed` and `payment_status = 'deposit_paid'`.
3. On cancellation, insert a `refund` row (full or partial, per the business's policy). When it succeeds, update `payment_status`.

Add policy columns to **businesses**: `deposit_percent smallint` (or use a fixed `deposit_cents` per service) and `refund_window_hours integer` for the free-cancellation cutoff.

Indexes: see the Indexes section.

## Recurring appointments

A recurring booking is a **series** (the rule) plus real `appointments` rows (the occurrences). Occurrences are materialised, so the exclusion constraint, payments, status and notes all work per visit with no special cases. A background job creates occurrences up to a rolling horizon (e.g. 6 months ahead).

**appointment_series**

| column | type | notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL | |
| practitioner_id, service_id, customer_id | uuid NOT NULL | composite FKs with `business_id`, as on `appointments` |
| frequency | text NOT NULL | CHECK in (`daily`,`weekly`,`monthly`) |
| interval_count | integer NOT NULL | default 1, CHECK > 0; "every 2 weeks" = `weekly`, 2 |
| by_weekday | smallint[] | weekly only, values 0–6; null = weekday of `first_date` |
| by_month_day | smallint | monthly only, 1–31; a short month uses its last day |
| first_date | date NOT NULL | local date in the business timezone |
| start_time | time NOT NULL | local wall-clock time, so it stays correct across DST |
| duration_minutes, buffer_minutes | integer NOT NULL | snapshot, as on appointments |
| price_cents, currency | integer, char(3) NOT NULL | snapshot copied to each occurrence |
| until_date | date | end of the series |
| max_occurrences | integer | CHECK > 0; at most one of `until_date` and `max_occurrences`, both null = open-ended |
| generated_through | date NOT NULL | the job has created occurrences up to here |
| status | text NOT NULL | CHECK in (`active`,`ended`,`cancelled`); default `active` |
| created_at, updated_at | timestamptz NOT NULL | |

**appointments**: add two columns

| column | type | notes |
|---|---|---|
| series_id | uuid | composite FK (business_id, series_id) → appointment_series; null for one-off bookings |
| occurrence_date | date | the date the rule produced, kept even if this visit is moved |
| | | partial unique index on `(series_id, occurrence_date)` WHERE `deleted_at IS NULL`, so the job can't create a visit twice |

**appointment_series_conflicts** (dates the job could not book)

| column | type | notes |
|---|---|---|
| series_id, business_id | uuid NOT NULL | composite FK |
| occurrence_date | date NOT NULL | PRIMARY KEY (series_id, occurrence_date) |
| reason | text NOT NULL | `overlap` or `time_off` |
| created_at | timestamptz NOT NULL | |

Generation, per series, in one transaction:

```sql
-- for each date the rule yields in (generated_through, horizon]:
INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                          starts_at, ends_at, price_cents, currency,
                          series_id, occurrence_date)
VALUES (...)  -- starts_at = (date + start_time) AT TIME ZONE businesses.timezone
ON CONFLICT DO NOTHING;  -- also skips exclusion-constraint overlaps
-- then record any date that produced no row in appointment_series_conflicts
-- and UPDATE appointment_series SET generated_through = horizon.
```

Editing and cancelling:

- **One visit:** edit or cancel that `appointments` row. `occurrence_date` stays, so the job never recreates it.
- **This and following:** set `until_date` on the old series to the day before, soft-delete or cancel its later occurrences, and create a new series from the change date. Past visits stay on the old series.
- **Whole series:** `status = 'cancelled'`, then cancel all future occurrences in the same transaction. Past visits are untouched.
- **Changing the time of day or practitioner** is also "this and following", since the snapshot columns must match what was booked.
- **Payments and deposits** attach to each occurrence. Whether a series takes one deposit or one per visit is a policy choice; the ledger supports either.
- **Soft delete and audit** apply to both new tables like any other (`deleted_at`, `deleted_by`, audit trigger).
- **Working hours and time off:** the job checks them for each date and records a conflict instead of booking outside availability.
- **Indexes:** see the Indexes section.

## Soft deletes and audit log

### Soft deletes

Every table gets two columns: `deleted_at timestamptz` (null = live) and `deleted_by uuid` (the acting user, null if unknown). That covers `businesses`, `practitioners`, `practitioner_working_hours`, `practitioner_time_off`, `services`, `practitioner_services`, `customers`, `appointments` and `payments`. The app deletes with `UPDATE ... SET deleted_at = now()` and every read filters `deleted_at IS NULL`. Create a `<table>_live` view per table, or use a query-layer default scope, so the filter isn't forgotten. Revoke `DELETE` from the app role so a hard delete can't happen by accident.

Uniqueness and exclusion rules must ignore deleted rows, or a deleted row would block its replacement. Change these:

| table | was | becomes |
|---|---|---|
| businesses | `slug` UNIQUE | unique index on `(slug)` WHERE `deleted_at IS NULL` |
| practitioners | UNIQUE `(business_id, email)` | same columns, partial WHERE `deleted_at IS NULL` |
| customers | UNIQUE `(business_id, email)` | same, partial |
| practitioner_services | PK `(practitioner_id, service_id)` | surrogate `id uuid` PK, plus partial unique index on `(practitioner_id, service_id)` |
| appointments | `no_practitioner_overlap` WHERE status in (...) | add `AND deleted_at IS NULL` to the WHERE clause |

Keep these as they are, so history stays resolvable:

- **`UNIQUE (business_id, id)`** (the targets of the composite FKs) stays a full constraint. Soft-deleted rows still exist, so child rows keep a valid reference.
- **`payments.idempotency_key` and `provider_payment_id`** stay fully unique. A deleted payment must never let a retry charge again.

Related rules:

- **No automatic cascade.** `ON DELETE CASCADE` only fires on hard deletes, so it no longer does anything useful. The app (or a trigger) soft-deletes children explicitly. Deleting a customer should probably also soft-delete their future appointments, in one transaction.
- **Deleting a parent that has live children** should be refused or cascaded by policy. Don't leave live appointments pointing at a deleted practitioner.
- **Restore** is `SET deleted_at = NULL, deleted_by = NULL`. It fails if a live row now holds the same email, slug or name. That is the right behaviour.
- **`is_active` stays** for "temporarily hidden, still bookable in history". `deleted_at` means "removed".
- **Payments are the exception in spirit.** The ledger is append-only and should rarely be soft-deleted. Soft delete exists for data-entry mistakes, and the audit log records it. Never delete a `succeeded` payment that has no matching refund.
- **Hard purge** (e.g. GDPR erasure) is a separate privileged job. It also redacts the matching `audit_log` rows' `old_data`/`new_data`.

### Audit log

One append-only table, filled by triggers so no code path can skip it.

**audit_log**

| column | type | notes |
|---|---|---|
| id | bigint PK | `GENERATED ALWAYS AS IDENTITY`; gives a stable order |
| business_id | uuid | tenant of the changed row (`id` for `businesses`); no FK, so entries survive a purge |
| table_name | text NOT NULL | |
| row_id | text NOT NULL | primary key of the changed row, as text (works for composite keys) |
| action | text NOT NULL | CHECK in (`insert`,`update`,`soft_delete`,`restore`,`delete`) |
| old_data | jsonb | null on insert |
| new_data | jsonb | null on delete |
| changed_fields | text[] | column names that differ, for updates |
| actor_id | uuid | from `app.user_id`; null for system jobs |
| request_id | text | from `app.request_id`, to group changes made by one request |
| created_at | timestamptz NOT NULL | default `clock_timestamp()` |

```sql
CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;

  -- skip no-op updates
  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data,
                         changed_fields, actor_id, request_id)
  VALUES (
    COALESCE((r->>'business_id')::uuid, CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    COALESCE(r->>'id', r->>'practitioner_id' || ':' || (r->>'service_id')),
    act, o, n,
    CASE WHEN TG_OP = 'UPDATE'
         THEN (SELECT array_agg(k) FROM jsonb_object_keys(n) k WHERE n->k IS DISTINCT FROM o->k) END,
    NULLIF(current_setting('app.user_id', true), '')::uuid,
    NULLIF(current_setting('app.request_id', true), '')
  );
  RETURN NULL;
END $$;

-- repeat for each table
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row();
```

Make the log tamper-resistant:

```sql
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, app_role;
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
```

Details:

- **The app sets context per transaction:** `SET LOCAL app.user_id = '...'` and `SET LOCAL app.request_id = '...'`, next to the existing `app.business_id`.
- **`audit_log` has no soft delete and no audit trigger on itself.** It is the one table exempt from "everything".
- **Indexes:** `(business_id, table_name, row_id, id)` for "history of this row", and `(business_id, created_at)` for "recent activity".
- **RLS:** enable it with the same `business_id` policy, but give it `SELECT` and `INSERT` only. Rows with null `business_id` (system jobs) are visible only to an admin role.
- **Volume:** the table grows fast. Partition by month on `created_at` once it gets big, and archive old partitions rather than deleting rows.
- **Sensitive data:** `old_data`/`new_data` hold full rows, including customer emails, phones and notes. Treat the log with the same access controls as the source tables, and consider excluding `customers.notes` from the snapshot.

## Indexes

Primary keys, `UNIQUE` constraints and the `no_practitioner_overlap` exclusion constraint already create indexes. The ones below are the extras, grouped by the query they serve. Because of soft delete, most are **partial** (`WHERE deleted_at IS NULL`), which keeps them small and matches the `_live` views. Tenant indexes lead with `business_id`, which is also what the RLS policy filters on. This section replaces the shorter index notes in the appointments, payments and recurring sections.

| query pattern | index | notes |
|---|---|---|
| Calendar: one practitioner's day or week | `appointments (practitioner_id, starts_at)` WHERE `deleted_at IS NULL` | The exclusion constraint's gist index also serves range overlap checks (availability search), but it can't sort or do equality on `starts_at` |
| Calendar: whole business, by date range | `appointments (business_id, starts_at)` WHERE `deleted_at IS NULL` | Covers the dashboard and "today's bookings" |
| Customer history and next visit | `appointments (customer_id, starts_at DESC)` WHERE `deleted_at IS NULL` | Also serves the FK check when a customer is deleted |
| Work queues by status (pending deposits to expire, reminders) | `appointments (business_id, status, starts_at)` WHERE `deleted_at IS NULL AND status IN ('pending','confirmed')` | Finished and cancelled visits stay out of the index |
| Appointments of a service | `appointments (service_id)` | Only needed to check FKs when a service is deleted and for "bookings per service" reports; skip if those are rare |
| Occurrences of a series | `appointments (series_id, starts_at)` WHERE `series_id IS NOT NULL` | The `(series_id, occurrence_date)` unique index already covers the job's dedupe |
| Public booking page lookup | `businesses (slug)` partial unique | Already created by the soft-delete change |
| Practitioner list for a business | `practitioners (business_id)` WHERE `deleted_at IS NULL AND is_active` | Small table; the unique `(business_id, email)` index would also work |
| Working hours for a day | `practitioner_working_hours (practitioner_id, weekday)` | Lookup during slot generation |
| Time off overlapping a range | `practitioner_time_off USING gist (practitioner_id, period)` WHERE `deleted_at IS NULL` | Needs `btree_gist`, already installed |
| Who can perform a service | `practitioner_services (service_id, practitioner_id)` WHERE `deleted_at IS NULL` | The reverse direction is covered by the partial unique `(practitioner_id, service_id)` |
| Service menu | `services (business_id, name)` WHERE `deleted_at IS NULL AND is_active` | |
| Customer search | `customers (business_id, lower(name) text_pattern_ops)`; `customers (business_id, phone)` | Email is covered by its unique index. Add a `pg_trgm` GIN index on `name` if you need "contains" search |
| Payments for an appointment | `payments (appointment_id)` | Used for the balance and `payment_status` |
| Refunds of a payment | `payments (refund_of)` WHERE `refund_of IS NOT NULL` | Used for the refund-total check |
| Stuck gateway payments | `payments (business_id, created_at)` WHERE `status = 'pending'` | For the reconciliation job |
| Series generation job | `appointment_series (business_id, status, generated_through)` WHERE `deleted_at IS NULL AND status = 'active'` | |
| Series conflicts to review | `appointment_series_conflicts (business_id, created_at)` | |
| Row history and recent activity | `audit_log (business_id, table_name, row_id, id)`; `audit_log (business_id, created_at)` | As in the audit section |

Example of the first two:

```sql
CREATE INDEX appt_by_practitioner ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appt_by_business_date ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
```

Guidelines:

- **Index foreign keys.** Postgres doesn't do it for you, and it's what makes parent deletes and the soft-delete child checks fast. The indexes above lead with `practitioner_id` or `customer_id` rather than `(business_id, ...)`. That is fine for lookups because the ids are globally unique, and RLS adds `business_id = ...` as a filter on the result. Postgres only needs the index for the FK check on the child side, and a leading id column serves that.
- **Write cost.** `appointments` is the busiest table and has five or so indexes. Add the work-queue and `service_id` indexes only when a query needs them.
- **Check with `EXPLAIN (ANALYZE, BUFFERS)`** on realistic data before adding more, and drop any index `pg_stat_user_indexes` shows as unused.
- **Create on live tables with `CREATE INDEX CONCURRENTLY`.**

## Rationale

- **Tenant isolation in the schema.** Every table except `businesses` itself carries `business_id NOT NULL`, including the join and child tables (`practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `payments`). All cross-table FKs are composite `(business_id, id)`, so nothing can link across businesses. Indexes on tenant tables should lead with `business_id`.
- **Row-level security as a backstop.** Enable RLS on every tenant table with a policy like `USING (business_id = current_setting('app.business_id')::uuid)`, and have the app `SET LOCAL app.business_id` per transaction. The app role must not own the tables or have `BYPASSRLS`.
- **Exclusion constraint over app-level checks.** The `EXCLUDE ... gist` constraint makes double-booking impossible even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **Snapshots on appointments.** `ends_at`, `price_cents` and `currency` are copied at booking time. Later edits to a service won't rewrite history.
- **`timestamptz` plus a business timezone.** Instants are stored in UTC. Recurring working hours are local `time` values interpreted in `businesses.timezone`, which keeps them correct across DST.
- **Money as integer cents** avoids float rounding. Currency is stored per row.
- **`practitioner_services` join table** lets each provider offer a subset of services, with optional price overrides.
- **Customers per business.** The same person at two businesses is two rows. This avoids cross-tenant data sharing. A global identity can be added later.
- **Text + CHECK for status** is easier to evolve than a Postgres enum, since adding a value is a constraint change rather than a type migration.
- **Append-only payment ledger.** Deposits and refunds are separate rows; `appointments.payment_status` is just a cached summary. An idempotency key and a unique gateway id guard against double charges and refunds.
- **Soft deletes with partial unique indexes.** Rows are never removed, so history, FKs and payments stay intact. Uniqueness rules apply only to live rows, so a deleted email can be reused.
- **Trigger-based audit log.** Triggers catch every writer (app, migrations, manual SQL). The log is append-only, and it stores before/after JSON so any row's history can be rebuilt.
- **Recurrence as rule plus materialised rows.** Each visit is a normal appointment, so double-booking protection, payments and per-visit edits need no special handling. Local `start_time` plus the business timezone keeps visits at the same wall-clock time across DST. The cost is a generation job and a horizon.
- **Left out on purpose:** card data (the gateway holds it), tax/invoicing, multi-service bookings, reminders and auth/users. A `appointment_services` join table is the usual next step if one booking needs several services.

## Changelog

1. Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments.
2. Payments: deposits and refunds in a single `payments` ledger.
3. Customer tagging (`tags`, `customer_tags`). **Dropped in change 7; no longer in the design.**
4. Multi-tenant: `business_id` on every table except `businesses`, with composite foreign keys.
5. Renamed staff to practitioners everywhere.
6. Soft deletes on all tables, plus a trigger-based `audit_log`.
7. Removed the tagging system.
8. Recurring appointments: `appointment_series` rule table plus materialised appointments.
9. Indexes section covering the main query patterns.
