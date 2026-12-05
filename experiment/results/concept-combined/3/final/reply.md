# Bookings app: Postgres schema

Multi-tenant schema: every row hangs off a `business`, enforced by composite FKs and row-level security (see Tenant scoping). Needs extensions `btree_gist` and `citext`. IDs are `uuid` (`gen_random_uuid()`), timestamps are `timestamptz`, money is integer cents.

## Tenant scoping

`businesses` is the tenant root, so it is scoped by its own `id`. Every other table carries `business_id uuid NOT NULL REFERENCES businesses(id)`, and it is the leading column of its indexes and unique constraints.

| Table | Scoped by | Tenant-safe because |
|---|---|---|
| practitioners, services, customers | `business_id` | each has `UNIQUE (business_id, id)` as a target for composite FKs |
| practitioner_services, practitioner_working_hours, practitioner_time_off | `business_id` | composite FKs to `practitioners` and `services` |
| appointment_series | `business_id` | composite FKs to `practitioners`, `services`, `customers`; `UNIQUE (business_id, id)` |
| appointments | `business_id` | composite FKs to `practitioners`, `services`, `customers`, `appointment_series`; `UNIQUE (business_id, id)` |
| payments | `business_id` | composite FKs to `appointments`, `customers`; `UNIQUE (business_id, id)` |
| refunds | `business_id` | composite FK to `payments` |
| audit_log | `business_id` | read-only for tenants through RLS; see Audit log |

**Two layers of enforcement**

1. **Composite FKs** stop a row from pointing at another tenant's row. They hold even if application code has a bug.
2. **Row-level security** stops queries from reading or writing another tenant's rows. Apply the same policy to every table except `businesses`:

```sql
ALTER TABLE practitioners ENABLE ROW LEVEL SECURITY;
ALTER TABLE practitioners FORCE ROW LEVEL SECURITY;   -- applies to the table owner too
CREATE POLICY tenant_isolation ON practitioners
  USING      (business_id = current_setting('app.business_id', true)::uuid)
  WITH CHECK (business_id = current_setting('app.business_id', true)::uuid);
-- repeat for services, customers,
-- practitioner_services, practitioner_working_hours, practitioner_time_off, appointment_series, appointments, payments, refunds
```

Each request sets the tenant inside its transaction:

```sql
BEGIN;
SELECT set_config('app.business_id', $1, true);  -- true = reset at transaction end
-- queries here
COMMIT;
```

If the setting is missing, `current_setting(..., true)` returns NULL, the comparison is NULL, and no rows match. A forgotten tenant therefore returns nothing, not everything.

**Caveats**

- The app must connect as a role that is not a superuser and does not have `BYPASSRLS`. Both skip policies. Use a separate role for migrations and admin jobs.
- Use `set_config(..., true)` inside a transaction. With a session-level setting, a pooled connection can carry one tenant's id into the next request.
- Don't use `ON DELETE SET NULL` on a composite FK such as `refunds.created_by_practitioner_id` or `appointments.series_id`. It would also null `business_id`, which is `NOT NULL`. Use `ON DELETE SET NULL (created_by_practitioner_id)` on Postgres 15+, or leave the default `NO ACTION` and deactivate practitioners instead of deleting them.
- `payments.provider_payment_id` and `refunds.provider_refund_id` stay globally unique on `(provider, id)`. Provider IDs are already unique across tenants, and webhooks arrive without a tenant, so the webhook handler looks up the row to find the tenant.

## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | NOT NULL |
| slug | citext | NOT NULL, partial UNIQUE WHERE `deleted_at IS NULL` (public booking URL) |
| timezone | text | NOT NULL, default `'UTC'` (IANA name) |
| currency | char(3) | NOT NULL, default `'USD'` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz | NOT NULL, default `now()` |
| deleted_at | timestamptz | soft delete |

## practitioners, practitioner_services, practitioner_working_hours, practitioner_time_off

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | partial UNIQUE (business_id, email) WHERE `deleted_at IS NULL` |
| phone | text | |
| role | text | CHECK in (`owner`,`admin`,`provider`) |
| is_bookable | boolean | NOT NULL, default true |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) for composite FKs |

**practitioner_services** (which practitioners perform which service)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| price_cents | integer | optional override, CHECK >= 0 |
| deleted_at | timestamptz | soft delete; re-adding the pair clears it instead of inserting |
| | | PK (business_id, practitioner_id, service_id) |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| weekday | smallint | CHECK 0–6 |
| start_time, end_time | time | CHECK end_time > start_time |
| deleted_at | timestamptz | soft delete |

**practitioner_time_off**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| during | tstzrange | NOT NULL |
| reason | text | |
| deleted_at | timestamptz | soft delete |

## services

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| description | text | |
| duration_minutes | integer | NOT NULL, CHECK > 0 |
| buffer_minutes | integer | NOT NULL, default 0, CHECK >= 0 |
| price_cents | integer | NOT NULL, CHECK >= 0 |
| deposit_cents | integer | NOT NULL, default 0, CHECK >= 0 AND <= price_cents |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) |

## customers

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | partial UNIQUE (business_id, email) WHERE `email IS NOT NULL AND deleted_at IS NULL` |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | NOT NULL, default false |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) |

Customers are per business, not global, so one person booking at two businesses gets two rows and neither business sees the other's data.

## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| starts_at | timestamptz | NOT NULL |
| ends_at | timestamptz | NOT NULL, CHECK ends_at > starts_at |
| status | text | NOT NULL, default `'confirmed'`, CHECK in (`pending`,`confirmed`,`completed`,`cancelled`,`no_show`) |
| price_cents | integer | NOT NULL, price snapshot at booking time |
| deposit_cents | integer | NOT NULL, default 0, deposit required (snapshot) |
| series_id, occurrence_date, is_exception | | recurring bookings only, see Recurring appointments |
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete; for entry mistakes and duplicates. Use `status = 'cancelled'` for real cancellations |
| | | UNIQUE (business_id, id), the target of the payments composite FK |

Double-booking guard:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL);
```

The `deleted_at IS NULL` condition frees the slot when an appointment is soft-deleted. Restoring one re-runs the constraint, so it fails if someone has since booked that slot.

Indexes: `(business_id, starts_at)`, `(business_id, customer_id, starts_at DESC)`. The exclusion constraint already indexes `(practitioner_id, time range)`.

## Recurring appointments

A recurring booking is one `appointment_series` row (the rule) plus real `appointments` rows for each occurrence, created ahead of time. Because every occurrence is an ordinary appointment, the double-booking constraint, payments, refunds, soft deletes and the audit log all work on them unchanged.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| frequency | text | NOT NULL, CHECK in (`daily`,`weekly`,`monthly`) |
| interval_count | integer | NOT NULL, default 1, CHECK > 0 (every N days, weeks or months) |
| by_weekday | smallint[] | weekly only, values 0–6 (same numbering as `practitioner_working_hours.weekday`). NULL means the weekday of `start_date` |
| start_date | date | NOT NULL, first occurrence, in the business time zone |
| start_time | time | NOT NULL, local wall-clock time |
| timezone | text | NOT NULL, IANA name copied from the business when the series is created |
| duration_minutes | integer | NOT NULL, CHECK > 0, snapshot from the service |
| price_cents | integer | NOT NULL, CHECK >= 0, snapshot, copied to each occurrence |
| deposit_cents | integer | NOT NULL, default 0, snapshot, copied to each occurrence |
| until_date | date | last possible date, optional |
| occurrence_count | integer | optional, CHECK > 0. At least one of `until_date` and `occurrence_count` is required, so no series is open-ended (CHECK) |
| exdates | date[] | NOT NULL, default `'{}'`, local dates removed from the series and never regenerated |
| materialized_through | date | NOT NULL, last date the generator has covered |
| notes | text | |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id), the target of the appointments composite FK |

**Changes to `appointments`**

| New column | Type | Notes |
|---|---|---|
| series_id | uuid | composite FK (business_id, series_id), NULL for one-off bookings. Do not use composite `SET NULL` (see Tenant scoping) |
| occurrence_date | date | local date this row was generated for. Never changes, even if the appointment is moved |
| is_exception | boolean | NOT NULL, default false. True once this occurrence was edited on its own (time, practitioner, notes) |

```sql
CREATE UNIQUE INDEX appointments_one_per_occurrence
  ON appointments (business_id, series_id, occurrence_date)
  WHERE series_id IS NOT NULL;           -- not partial on deleted_at, see below

ALTER TABLE appointments ADD CONSTRAINT series_needs_date
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL));
```

The unique index counts cancelled and soft-deleted rows too. That is what stops the generator from re-creating an occurrence someone cancelled or deleted.

**Generating occurrences.** A job (and the booking request itself) expands the rule into dates in the series `timezone`, then converts each local date and `start_time` to `timestamptz`. Doing it this way keeps a 10:00 appointment at 10:00 across a DST change. Don't add 7 days to a `timestamptz`. The job:

- generates up to a horizon, for example 12 months ahead, and sets `materialized_through`. A daily job extends it, so the table never holds years of future rows;
- skips dates in `exdates` and dates that already have an appointment;
- inserts each occurrence inside a savepoint. If the exclusion constraint rejects one (the practitioner is busy or on time off), that date is skipped and reported back to the app instead of failing the whole series. At booking time the app should show the user which dates conflict before saving;
- stops at `until_date` or when `occurrence_count` occurrences have been generated, counting skipped dates.

**Editing and cancelling**

| Action | What happens |
|---|---|
| Cancel one occurrence | `status = 'cancelled'` on that appointment. It stays in place, so it isn't regenerated |
| Edit one occurrence | update that appointment and set `is_exception = true` |
| Cancel this and all later | set `until_date` on the series to the day before, and cancel the later future occurrences that are not `completed` |
| Edit this and all later | end the old series as above and create a new series from that date. Past occurrences keep pointing at the old rule, so history stays right |
| Delete the whole series | soft-delete the series and the future occurrences that are still `pending` or `confirmed`. Past ones are kept |

Occurrences that are `completed`, or that have a succeeded payment, are never rewritten by a series edit. Deposits and refunds are per occurrence, because each is its own appointment.

Indexes: `appointment_series (business_id, customer_id)` and `(business_id, practitioner_id)`, both `WHERE deleted_at IS NULL`; `appointments (business_id, series_id, starts_at)` `WHERE series_id IS NOT NULL AND deleted_at IS NULL`; and one on `appointment_series (materialized_through)` for the generator job, `WHERE deleted_at IS NULL`.

## payments, refunds

Deposits are `payments` rows tied to an appointment. Refunds are separate rows tied to a payment, so a payment can be refunded in parts and the history is kept. Rows are never updated to "undo" money movement. They have `deleted_at` like every table, but it only hides a row created by mistake (for example a test payment). It never reverses money, and sums of net paid amounts ignore it.

**payments**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| appointment_id | uuid | composite FK (business_id, appointment_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| kind | text | NOT NULL, default `'deposit'`, CHECK in (`deposit`,`balance`) |
| amount_cents | integer | NOT NULL, CHECK > 0 |
| currency | char(3) | NOT NULL, copied from the business |
| status | text | NOT NULL, default `'pending'`, CHECK in (`pending`,`succeeded`,`failed`) |
| provider | text | NOT NULL (e.g. `stripe`) |
| provider_payment_id | text | UNIQUE (provider, provider_payment_id) |
| idempotency_key | text | NOT NULL, UNIQUE (business_id, idempotency_key), so retries can't double-charge |
| failure_reason | text | |
| paid_at | timestamptz | set when `succeeded` |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete (hide only, see above). Unique keys stay unconditional so a deleted row still blocks a duplicate charge |
| | | UNIQUE (business_id, id) |

**refunds**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| payment_id | uuid | composite FK (business_id, payment_id) |
| amount_cents | integer | NOT NULL, CHECK > 0 |
| reason | text | e.g. `customer_cancelled`, `business_cancelled`, `goodwill` |
| status | text | NOT NULL, default `'pending'`, CHECK in (`pending`,`succeeded`,`failed`) |
| provider_refund_id | text | UNIQUE (provider, provider_refund_id) |
| idempotency_key | text | NOT NULL, UNIQUE (business_id, idempotency_key) |
| created_by_practitioner_id | uuid | composite FK (business_id, practitioner_id), null if automatic; no composite `SET NULL` (see Tenant scoping) |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete (hide only) |

**Refund cap.** Total refunds (pending and succeeded) for a payment must not exceed its amount. A CHECK can't see other rows, so enforce it in the refund transaction:

```sql
BEGIN;
SELECT amount_cents FROM payments WHERE business_id = $2 AND id = $1 AND status = 'succeeded' FOR UPDATE;
-- reject if COALESCE(SUM(amount_cents) FILTER (WHERE status <> 'failed'), 0) + $new > amount_cents
INSERT INTO refunds (...) VALUES (...);
COMMIT;
```

The `FOR UPDATE` lock serializes concurrent refunds on the same payment. A constraint trigger can repeat the check as a backstop.

**Derived, not stored:** the net paid amount is the sum of succeeded payments minus the sum of non-failed refunds. Show "refunded" or "partially refunded" from that, rather than adding a status column that can drift.

**Changes to earlier tables**

- `services.deposit_cents` integer NOT NULL, default 0, CHECK `>= 0 AND <= price_cents`.
- `appointments.deposit_cents` integer NOT NULL, default 0, a snapshot of the deposit required at booking time.
- An appointment can start as `pending` and move to `confirmed` once its deposit payment succeeds.

Index: `payments (business_id, appointment_id)`, `refunds (business_id, payment_id)`.

## Soft deletes

Every table, including the join tables and `appointment_series`, has `deleted_at timestamptz` (NULL means live). Deleting is `UPDATE ... SET deleted_at = now()`, and restoring sets it back to NULL. The application role gets no `DELETE` privilege, so a hard delete can only come from the admin role (see Purging).

**Rules that follow from this**

- **Uniqueness ignores deleted rows.** Every business-key unique constraint becomes a partial unique index `WHERE deleted_at IS NULL`: `businesses.slug`, `practitioners (business_id, email)`, `customers (business_id, email)`. A deleted customer's email can be reused. Restoring the old row then fails if the key is taken again, and the app should show that as a conflict.
- **Keys that are not business keys stay unconditional.** The primary keys, `UNIQUE (business_id, id)`, the payment provider and idempotency keys, and `(business_id, series_id, occurrence_date)` on `appointments` all still count deleted rows. The last one is what stops a deleted occurrence from being regenerated.
- **Join tables restore instead of re-inserting.** `practitioner_services` keeps its natural primary key, so adding a pair that was removed clears `deleted_at` (`INSERT ... ON CONFLICT (...) DO UPDATE SET deleted_at = NULL`).
- **No cascades.** Foreign keys are `NO ACTION`, and a soft delete does not touch child rows. Deleting an `appointment_series` therefore does not delete its occurrences. The app does that explicitly for future ones (see Recurring appointments). Children of a deleted parent are hidden by filtering the parent, not by deleting them. This is what keeps restore a single-row operation.
- **Parent deletes are checked in the app.** Soft-deleting a practitioner, service or customer should be refused, or ask for confirmation, while it has future non-cancelled appointments. The foreign keys cannot see `deleted_at`, so the database will not stop it.
- **Queries must filter.** Every read adds `deleted_at IS NULL` on each table it touches, including joined ones. To avoid forgetting, expose live-only views and have the app read from them:

```sql
CREATE VIEW customers_live WITH (security_invoker = true) AS
  SELECT * FROM customers WHERE deleted_at IS NULL;   -- security_invoker needs PG15+
```

- **RLS does not hide deleted rows.** The tenant policy stays as it is, because restore and the audit trail need to see them.
- **Indexes:** replace the plain indexes on `appointments` and `payments`/`refunds` with partial ones `WHERE deleted_at IS NULL`, since almost every query is for live rows.
- **Money tables:** on `payments` and `refunds`, `deleted_at` only hides a row entered by mistake. It never counts as a refund, and net-paid sums ignore it.
- **`active` is separate.** Retiring a practitioner or service (`active = false`) keeps it in history and reports. Deleting it removes it from everything.

**Purging.** Soft-deleted rows are kept for a retention period you choose, then removed by an admin job (for example a customer's erasure request under GDPR). The job runs as the admin role and writes a `hard_delete` row to the audit log first. Note that the audit log keeps `old_data` copies of the row, so erasure also means redacting those entries.

## Audit log

One append-only table records every change to every other table. Triggers write it, so it works even when a change comes from a script or a console session instead of the app.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint | PK, `GENERATED ALWAYS AS IDENTITY`, gives a total order |
| business_id | uuid | FK → businesses, NOT NULL; for `businesses` rows it is the row's own `id` |
| table_name | text | NOT NULL |
| row_pk | jsonb | NOT NULL, the primary key, e.g. `{"id": "..."}` or `{"business_id": "...", "practitioner_id": "...", "service_id": "..."}` for join tables |
| action | text | NOT NULL, CHECK in (`insert`,`update`,`soft_delete`,`restore`,`hard_delete`) |
| old_data | jsonb | whole row before the change, NULL on insert |
| new_data | jsonb | whole row after the change, NULL on hard delete |
| changed_columns | text[] | on update, soft delete and restore: the columns that changed, ignoring `updated_at` |
| actor_id | uuid | who did it (a practitioner id), NULL for system jobs |
| actor_type | text | e.g. `practitioner`, `customer`, `system`, `webhook` |
| request_id | text | ties together all rows written by one request |
| occurred_at | timestamptz | NOT NULL, default `now()` (transaction start) |

Indexes: `(business_id, table_name, row_pk, id)` for "history of this row", `(business_id, occurred_at DESC)` for the activity feed, and `(business_id, actor_id, occurred_at DESC)`.

**Trigger.** One generic function, attached to each table with the primary key columns as arguments:

```sql
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := coalesce(n, o);
  changed text[];
  act text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO changed FROM jsonb_each(n)
     WHERE key <> 'updated_at' AND o -> key IS DISTINCT FROM n -> key;
    IF changed IS NULL THEN RETURN NULL; END IF;     -- nothing but updated_at changed
    act := CASE WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
                ELSE 'update' END;
  ELSIF TG_OP = 'DELETE' THEN act := 'hard_delete';
  ELSE act := 'insert';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_pk, action, old_data, new_data,
                         changed_columns, actor_id, actor_type, request_id)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (SELECT jsonb_object_agg(k, r -> k) FROM unnest(TG_ARGV) AS k),
    act, o, n, changed,
    nullif(current_setting('app.actor_id',   true), '')::uuid,
    nullif(current_setting('app.actor_type', true), ''),
    nullif(current_setting('app.request_id', true), ''));
  RETURN NULL;                                       -- AFTER trigger, return value is ignored
END $$;

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_row('business_id', 'practitioner_id', 'service_id');
-- repeat for every table (including appointment_series), passing its primary key columns
```

Each request sets the actor next to the tenant, in the same transaction:

```sql
SELECT set_config('app.business_id', $1, true),
       set_config('app.actor_id',    $2, true),
       set_config('app.actor_type',  $3, true),
       set_config('app.request_id',  $4, true);
```

**Making it tamper-resistant**

- The app role gets `SELECT` on `audit_log` and nothing else. Only the trigger function, which is `SECURITY DEFINER` and owned by the migration role, can insert.
- Enable RLS on `audit_log` with a read policy `USING (business_id = current_setting('app.business_id', true)::uuid)`. Do not `FORCE` it, so the function owner can still insert.
- Nobody updates or deletes audit rows. Pruning, if you ever need it, is a partition drop by the admin role.
- `actor_id` comes from a setting the app writes, so it is only as trustworthy as the app. The row itself (what changed and when) comes from the database and is trustworthy.

**Cost and size**

- `old_data` and `new_data` hold whole rows, which is simple and makes any point in time reconstructable, but it roughly doubles write volume. If that hurts, store only the changed columns in `old_data` and `new_data`.
- Range-partition `audit_log` by `occurred_at` (monthly) once it gets large.
- Customer name, email and phone are copied into the log. Apply the same retention and erasure rules to it as to the source tables (see Soft deletes, Purging).

## Indexes

Indexes are listed by the query they serve. Every index starts with `business_id` (see Tenant scoping), and is partial on `deleted_at IS NULL` unless noted, since nearly every read is for live rows. Indexes already described on a table are repeated here so this is the complete list.

| Query pattern | Index | Notes |
|---|---|---|
| Is this practitioner free for this time range? (booking, conflict check) | the `no_practitioner_overlap` exclusion constraint, a GiST on `(practitioner_id, tstzrange(starts_at, ends_at))` | Also the double-booking guard. It only covers `pending`/`confirmed` live rows, which is what an availability check wants |
| Practitioner's calendar, including cancelled and no-show | `appointments (business_id, practitioner_id, starts_at)` | The GiST above can't serve this, because its predicate excludes cancelled rows |
| Business-wide day or week view, "today's bookings" | `appointments (business_id, starts_at)` | |
| Customer's booking history | `appointments (business_id, customer_id, starts_at DESC)` | Also serves the customer FK check |
| Bookings by service (reports, "can this service be deleted?") | `appointments (business_id, service_id, starts_at)` | Backs the composite FK to `services` |
| Open slots: working hours for a practitioner and weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` | |
| Open slots: time off overlapping a range | GiST `practitioner_time_off (practitioner_id, during)` | Needs `btree_gist` for the `uuid` column. Not tenant-leading, because `practitioner_id` is already unique to one tenant |
| Which practitioners perform service X | `practitioner_services (business_id, service_id, practitioner_id)` | The primary key covers the other direction (practitioner → services) |
| Public booking page by URL | partial unique on `businesses (slug)` | Runs before a tenant is known, so there is no `business_id` prefix |
| Customer lookup by email (login, dedupe) | partial unique `customers (business_id, email)` | Same for `practitioners (business_id, email)` |
| Customer lookup by phone | `customers (business_id, phone)` | Where `phone IS NOT NULL` as well |
| Customer search by name | optional: GIN trigram on `customers (name gin_trgm_ops)` | Needs `pg_trgm`. Add it only when prefix search on `(business_id, name)` isn't enough |
| Payments for an appointment | `payments (business_id, appointment_id)` | |
| Refunds for a payment, refund-cap sum | `refunds (business_id, payment_id)` | |
| Payment webhook (no tenant yet) | `UNIQUE (provider, provider_payment_id)` and `(provider, provider_refund_id)` | Unconditional, not partial |
| Retry or double-charge guard | `UNIQUE (business_id, idempotency_key)` on `payments` and `refunds` | Unconditional |
| Recurring: series for a customer or practitioner | `appointment_series (business_id, customer_id)` and `(business_id, practitioner_id)` | |
| Recurring: occurrences of a series | `appointments (business_id, series_id, starts_at)` | `WHERE series_id IS NOT NULL AND deleted_at IS NULL` |
| Recurring: generator doesn't recreate a date | `UNIQUE appointments (business_id, series_id, occurrence_date)` | Not partial on `deleted_at`, on purpose |
| Recurring: daily job finds series to extend | `appointment_series (materialized_through)` | Not tenant-leading, because the job runs across all tenants as the admin role |
| Audit: history of one row | `audit_log (business_id, table_name, row_pk, id)` | |
| Audit: activity feed, and by actor | `(business_id, occurred_at DESC)` and `(business_id, actor_id, occurred_at DESC)` | Not partial. The log has no `deleted_at` |

**Notes**

- **Foreign keys.** Postgres doesn't index the referencing side of an FK. Each composite FK needs an index with `(business_id, x_id)` leading, or a parent delete or a "children of X" query scans the child table. The rows above cover the ones that matter. Tables with a small row count per tenant (`services`, `practitioner_time_off`) can skip it.
- **Don't index `status`.** It has five values and is almost always combined with a time or key filter that is already indexed.
- **Write cost.** `appointments` has five indexes plus the GiST. That is acceptable for a bookings workload, which is read-heavy. Before adding another, check it against the table above.
- **Not verified.** Index choices come from the expected queries, not from `EXPLAIN` on real data. Check them once there is traffic.

## Rationale

- **Tenant isolation:** `business_id` is on every table except `businesses`, the tenant root. Child tables use composite FKs `(business_id, x_id)`, so an appointment can't link a practitioner from one business to a customer from another. Row-level security on top means a query can't see or write another tenant's rows even if it forgets a `WHERE business_id = ...`.
- **No double-booking in the app layer:** the `EXCLUDE ... gist` constraint makes Postgres reject overlapping active appointments for a practitioner, even under concurrent inserts. Cancelled and completed rows are excluded, so slots free up.
- **Time:** `timestamptz` everywhere, with the IANA zone stored on `businesses`. Convert to local time at the edge, which keeps recurring weekly hours correct across DST.
- **Snapshots:** `appointments.price_cents` and the stored `ends_at` don't change if the service is edited later. Duration is applied once at booking time.
- **Practitioners ↔ services:** many-to-many through `practitioner_services`, with an optional per-practitioner price.
- **Availability:** weekly hours plus a time-off range table. Open slots are computed by subtracting appointments and time off from working hours. They aren't stored.
- **Money:** integer cents plus a currency code, so there are no float rounding problems.
- **Text enums:** `text` + `CHECK` for status and role, which is easier to migrate than native enums.
- **Soft delete vs. active flags:** `deleted_at` on every table means "removed, restorable". `active` on practitioners and services means "retired, still shown in history". Appointments reference practitioners and services that may be retired, so both are kept.
- **Audit log:** one append-only `audit_log` table filled by triggers, so every insert, update, soft delete and restore is recorded without relying on app code.
- **Recurring appointments:** a rule table plus real appointment rows, rather than computing occurrences on the fly. The exclusion constraint, payments and the audit log then apply to each occurrence with no special cases. The cost is a generator job and a bounded horizon. Local date plus time zone are stored so DST doesn't shift the time.
- **Left out for now:** practitioner login/auth, multi-location, reminders, and rules more complex than daily, weekly or monthly (such as "second Tuesday"). Each is an additive table later.

## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, with a rationale.
2. Payments: deposits and refunds.
3. Customer tagging (`customer_tags`, `customer_tag_assignments`). **Removed in request 7.**
4. Multi-tenant: `business_id` on every table, composite FKs and row-level security.
5. Renamed staff to practitioners.
6. Soft deletes on every table, plus a trigger-based audit log.
7. Dropped the tagging system.
8. Recurring appointments (`appointment_series`).
9. Indexes section.
