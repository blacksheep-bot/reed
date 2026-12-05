# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');
```

## businesses
| column | type | notes |
|---|---|---|
| id | bigint generated always as identity PK | |
| name | text NOT NULL | |
| slug | citext NOT NULL UNIQUE | public URL handle |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| created_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete |

## practitioners
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL default 'practitioner' | e.g. owner / admin / practitioner |
| is_active | boolean NOT NULL default true | |
| created_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete; NULL = live |

Also `UNIQUE (business_id, id)` so child tables can enforce same-business FKs.

## services
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL CHECK (> 0) | |
| buffer_minutes | integer NOT NULL default 0 CHECK (>= 0) | cleanup time after |
| price_cents | integer NOT NULL CHECK (>= 0) | |
| deposit_cents | integer NOT NULL default 0 CHECK (>= 0 AND <= price_cents) | 0 = no deposit required |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL default true | |
| deleted_at | timestamptz | soft delete; NULL = live |

## practitioner_services (who can perform what)
| column | type | notes |
|---|---|---|
| business_id | bigint NOT NULL | |
| practitioner_id | bigint NOT NULL | composite FK `(business_id, practitioner_id)` → practitioners |
| service_id | bigint NOT NULL | composite FK `(business_id, service_id)` → services |
| deleted_at | timestamptz | soft delete; NULL = live |
| | PRIMARY KEY (practitioner_id, service_id) | |

## practitioner_working_hours
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL | |
| practitioner_id | bigint NOT NULL | composite FK `(business_id, practitioner_id)` → practitioners |
| weekday | smallint NOT NULL CHECK (0–6) | 0 = Sunday |
| start_time | time NOT NULL | local to business timezone |
| end_time | time NOT NULL CHECK (> start_time) | |
| deleted_at | timestamptz | soft delete; NULL = live |

## customers
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| created_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete; NULL = live |

Add `UNIQUE (business_id, id)` to `appointment_series`, `appointments` and `payments` too, as FK targets.

## appointments
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL | |
| practitioner_id | bigint NOT NULL | |
| service_id | bigint NOT NULL | |
| customer_id | bigint NOT NULL | |
| series_id | bigint | NULL for one-off bookings; composite FK `(business_id, series_id)` → appointment_series |
| original_starts_at | timestamptz | the slot the series generated; stays put when this one occurrence is moved. NULL if not in a series |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL CHECK (> starts_at) | |
| status | appointment_status NOT NULL default 'pending' | |
| price_cents | integer NOT NULL | snapshot at booking time |
| deposit_cents | integer NOT NULL default 0 | snapshot of deposit due |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete; NULL = live |

Constraints:
- Composite FKs `(business_id, practitioner_id)`, `(business_id, service_id)`, `(business_id, customer_id)`, `(business_id, series_id)` → the `UNIQUE (business_id, id)` keys, so an appointment can never mix tenants.
- No double booking per practitioner:
  ```sql
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
  ```
- `UNIQUE (series_id, original_starts_at) WHERE series_id IS NOT NULL`, so the generator can't create the same occurrence twice.
- Indexes: see [Indexes](#indexes).

## appointment_series
A recurring booking, such as "every Tuesday 10:00 for 8 weeks". The series holds the rule. Each occurrence is a normal `appointments` row, so the double-booking constraint, payments, status and reminders work unchanged.

| column | type | notes |
|---|---|---|
| id | bigint identity PK | UNIQUE (business_id, id) |
| business_id | bigint NOT NULL | |
| practitioner_id / service_id / customer_id | bigint NOT NULL | composite FKs on `business_id`, as for appointments |
| frequency | text NOT NULL CHECK (in 'daily','weekly','monthly') | |
| interval_count | integer NOT NULL default 1 CHECK (> 0) | every N days/weeks/months |
| by_weekday | smallint[] | weekly only, 0 = Sunday; NULL = same weekday as `first_starts_at` |
| first_starts_at | timestamptz NOT NULL | first occurrence |
| local_start_time | time NOT NULL | wall-clock start in `businesses.timezone`, so occurrences keep their time across DST |
| until_date | date | end date (inclusive) |
| max_occurrences | integer CHECK (> 0) | CHECK (`until_date IS NOT NULL OR max_occurrences IS NOT NULL`), so a series is never unbounded |
| generated_until | timestamptz NOT NULL | how far occurrences have been materialized |
| status | text NOT NULL default 'active' | `active`, `ended`, `cancelled` |
| created_at / updated_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete; NULL = live |

Behaviour:
- **Materialize ahead.** Creating a series inserts occurrences up to a horizon (say 6 months, or all of them if the series is bounded and short). A daily job extends `generated_until` for longer series.
- **Conflicts.** Each occurrence is inserted separately inside a savepoint. An occurrence that hits the exclusion constraint is skipped and reported to the caller. The booker can pick another time for it, and the series continues.
- **Edit one occurrence.** Update that appointment. `original_starts_at` keeps the link to the rule, so regeneration doesn't recreate the old slot.
- **Edit this and following.** End the current series (`until_date` just before the change), then create a new series from that date. Past occurrences are untouched.
- **Cancel one or all.** One cancels that appointment. All sets series `status = 'cancelled'` and cancels the future `pending`/`confirmed` occurrences, and past ones stay as history.
- **Price and deposit.** Each occurrence snapshots price, deposit and currency at generation time. Deposits are per occurrence, and refunds follow the usual rules.
- **Soft delete.** Soft-deleting a series soft-deletes its future live occurrences, as for the other cascades. Past occurrences stay.

## payments
One row per money movement (an append-only ledger). A deposit is a `deposit` row. A refund is a `refund` row pointing at the deposit it reverses. Amounts are always positive, and `kind` gives the direction.

| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL | |
| appointment_id | bigint NOT NULL | composite FK `(business_id, appointment_id)` → appointments |
| kind | payment_kind NOT NULL | |
| status | payment_status NOT NULL default 'pending' | |
| amount_cents | integer NOT NULL CHECK (> 0) | |
| currency | char(3) NOT NULL | must match the appointment |
| refunds_payment_id | bigint | composite FK `(business_id, refunds_payment_id)` → payments `(business_id, id)`; required for refunds, NULL for deposits |
| provider | text NOT NULL | e.g. `stripe` |
| provider_ref | text | charge or refund ID at the processor |
| idempotency_key | text NOT NULL | UNIQUE (business_id, idempotency_key), so retries never double-charge |
| reason | text | refund reason |
| created_at / updated_at | timestamptz NOT NULL default now() | |
| deleted_at | timestamptz | soft delete; NULL = live |

Constraints and indexes:
- `CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL))`.
- `UNIQUE (provider, provider_ref)` where `provider_ref IS NOT NULL`.
- Refunds can't exceed the deposit. Enforce this in a trigger, or in a transaction that locks the deposit row and checks `sum(succeeded and pending refunds) + new <= deposit.amount_cents`.
- Index `(appointment_id)`, `(business_id, created_at)`.

Net paid for an appointment:
```sql
SELECT coalesce(sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END), 0)
FROM payments WHERE appointment_id = $1 AND status = 'succeeded';
```

Flow: booking with `deposit_cents > 0` creates the appointment as `pending` plus a `pending` deposit. When the processor confirms, the deposit becomes `succeeded` and the appointment becomes `confirmed`. Cancelling inserts a refund row, with the amount set by the business's cancellation policy.

## Soft deletes
Every table, including the join tables and `payments`, has `deleted_at timestamptz` (NULL = live). Rows are never `DELETE`d by the app.

- **Uniqueness only among live rows.** Each `UNIQUE` that a user could want to reuse becomes a partial unique index with `WHERE deleted_at IS NULL`: `businesses(slug)`, `practitioners(business_id, email)`, `customers(business_id, email)`, `payments(business_id, idempotency_key)` stays **fully unique** (a retry must never double-charge, even after a delete), and `practitioner_services` uses a partial unique on its key pair instead of the PK, so a link can be removed and re-added. `UNIQUE (business_id, id)` FK targets stay unconditional.
- **Double-booking constraint** gets `AND deleted_at IS NULL` in its `WHERE`, so a deleted appointment frees its slot.
- **Foreign keys still point at deleted rows**, so history stays intact (an appointment keeps its deleted service). `ON DELETE CASCADE` is gone; soft-deleting a parent soft-deletes its live children in the same transaction (business → everything; practitioner → hours, `practitioner_services`; service → `practitioner_services`; customers have no children to cascade). Appointments and payments are **not** cascaded from practitioner/service/customer deletes, since they are records of what happened. Deleting a business is the exception and hides them all.
- **Reads hide deleted rows.** Create a view per table (`live_customers`, ...) or add `deleted_at IS NULL` to the RLS `USING` clause, with a separate admin role for restores. `WITH CHECK` stays tenant-only.
- **Indexes** on hot paths become partial (`WHERE deleted_at IS NULL`), e.g. `(business_id, starts_at)` on appointments.
- **Restore** = set `deleted_at = NULL` (and re-run the child restore). It fails if a live row now holds the same unique value, which is the desired behaviour.
- **Payments caveat:** soft-deleting a payment does not undo money movement. Net-paid queries must keep counting `status = 'succeeded'` rows regardless of `deleted_at`; deleting is for hiding mistaken pending rows only. Restrict it to an admin role.
- **Retention:** a scheduled job may hard-delete rows older than the retention period (GDPR erasure). That delete is written to the audit log too.

## audit_log
Append-only record of every insert, update and delete (including soft delete and restore) on every table above.

| column | type | notes |
|---|---|---|
| id | bigint generated always as identity PK | |
| business_id | bigint | tenant, NULL only for system actions; no FK, so the log outlives hard deletes |
| table_name | text NOT NULL | |
| row_id | text NOT NULL | PK of the changed row (text covers composite keys like `42:7`) |
| action | text NOT NULL CHECK (in 'insert','update','soft_delete','restore','delete') | derived in the trigger from `deleted_at` changes |
| old_data | jsonb | NULL on insert |
| new_data | jsonb | NULL on delete |
| changed_fields | text[] | keys that differ, for updates |
| actor_type | text NOT NULL default 'user' | `user`, `system`, `webhook` |
| actor_id | bigint | practitioner who acted, from `app.actor_id` |
| request_id | text | from `app.request_id`, groups changes from one request |
| occurred_at | timestamptz NOT NULL default now() | `clock_timestamp()` |

- **Written by a trigger, not app code.** One generic `AFTER INSERT OR UPDATE OR DELETE ... FOR EACH ROW` function, attached to every table, so nothing can skip it:
  ```sql
  CREATE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  DECLARE act text; old_j jsonb := to_jsonb(OLD); new_j jsonb := to_jsonb(NEW); b bigint;
  BEGIN
    act := CASE TG_OP
      WHEN 'INSERT' THEN 'insert'
      WHEN 'DELETE' THEN 'delete'
      WHEN 'UPDATE' THEN CASE
        WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'soft_delete'
        WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restore'
        ELSE 'update' END
    END;
    INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data,
                           changed_fields, actor_id, request_id, occurred_at)
    VALUES (...);  -- business_id/row_id read from COALESCE(new_j, old_j); actor from current_setting('app.actor_id', true)
    RETURN NULL;
  END $$;
  ```
  The app sets `app.actor_id` and `app.request_id` with `SET LOCAL` next to `app.business_id`. `businesses` uses its own `id` as `business_id`.
- **Tamper-proof.** The app role gets `INSERT` only via the `SECURITY DEFINER` function: `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role`, plus a `BEFORE UPDATE OR DELETE` trigger that raises. Tenants may `SELECT` their own rows via RLS on `business_id`.
- **Indexes:** `(business_id, table_name, row_id, occurred_at)` for a row's history, `(business_id, occurred_at)` for the feed, `(business_id, actor_id, occurred_at)`.
- **Size:** partition by month on `occurred_at` and archive old partitions. Updates to `updated_at` only should be skipped (`changed_fields = {updated_at}`).
- **Sensitive data:** `old_data`/`new_data` contain customer PII. Erasure requests must scrub those fields, which is the one permitted update, done by a dedicated admin function that itself logs a row.

## Indexes
Organised by query pattern. All are partial with `WHERE deleted_at IS NULL` unless noted, and lead with `business_id` so they work with RLS. Primary keys and the unique constraints above already give you the lookups by `id`, `slug`, email and `idempotency_key`.

| # | Query pattern | Index | Table |
|---|---|---|---|
| 1 | **Calendar view**: one practitioner's day/week, or all practitioners for a business | `(business_id, practitioner_id, starts_at)` and `(business_id, starts_at)` | appointments |
| 2 | **Availability / double-booking check** | the GiST exclusion constraint's own index `(practitioner_id, tstzrange(starts_at, ends_at))`; no extra index needed. It only covers `pending`/`confirmed` rows | appointments |
| 3 | **Customer history and upcoming bookings** | `(business_id, customer_id, starts_at DESC)` | appointments |
| 4 | **Dashboard by status** (e.g. pending awaiting deposit, today's confirmed) | `(business_id, status, starts_at)` | appointments |
| 5 | **Series occurrences** (list, cancel all future, regenerate) | `(series_id, starts_at)`; the `(series_id, original_starts_at)` unique already covers the generator's dedupe | appointments |
| 6 | **Series generator job**: series that need extending | `(generated_until) WHERE status = 'active'` | appointment_series |
| 7 | **Customer search** by phone or name | `(business_id, phone)`; for fuzzy name search a `gin (name gin_trgm_ops)` index (needs `pg_trgm`). Email is covered by its unique index | customers |
| 8 | **Who can do this service** (booking flow), and a practitioner's services | PK `(practitioner_id, service_id)` covers the second; add `(business_id, service_id, practitioner_id)` for the first | practitioner_services |
| 9 | **Slot generation**: a practitioner's hours for a weekday | `(business_id, practitioner_id, weekday)` | practitioner_working_hours |
| 10 | **Payments for an appointment** (net-paid, refunds so far) | `(business_id, appointment_id)`; **not partial**, because net-paid must count deleted rows too | payments |
| 11 | **Webhook lookup** by processor ID | the unique `(provider, provider_ref)` | payments |
| 12 | **Stuck pending payments sweeper** | `(created_at) WHERE status = 'pending'` | payments |
| 13 | **Finance report** by date range | `(business_id, created_at)`; not partial, same reason as 10 | payments |
| 14 | **Row history, activity feed, actor lookup** | the three indexes listed under `audit_log` | audit_log |

Notes:
- **Foreign keys.** Postgres doesn't index the referencing side of an FK. Besides the indexes above, add `(business_id, service_id)` on `appointments` and `appointment_series`, and `(business_id, practitioner_id)`/`(business_id, customer_id)` on `appointment_series`, so parent deletes and restores don't scan. `refunds_payment_id` needs an index on `payments` too (partial on `refunds_payment_id IS NOT NULL`), which the refund-cap check uses.
- **Don't index `status` alone.** It has very low selectivity. It is only useful as the second column after `business_id`, as in 4.
- **Partial vs. complete.** Indexes on live rows stay small as soft-deleted rows accumulate. Restore and admin views that show deleted rows will fall back to the unique and FK indexes, which is acceptable for admin use.
- **Time ranges.** Index `starts_at` as a plain column, and write queries as `starts_at >= $from AND starts_at < $to`. Wrapping it in a function or casting to `date` defeats the index. Convert the business-local day to UTC bounds in the app.
- **Check before adding more.** Create these on the first migration, then use `pg_stat_user_indexes` to drop any with zero scans after a few weeks, because every index slows down writes.

## Rationale
- **Multi-tenant by `business_id`.** `businesses` is the tenant root. Every other table (practitioners, services, practitioner_services, practitioner_working_hours, customers, appointment_series, appointments, payments) has `business_id NOT NULL`, and composite FKs `(business_id, x_id)` enforce that related rows belong to the same business. Every tenant-owned table has `UNIQUE (business_id, id)` as an FK target.
- **Row-level security.** Enable it on every table with a `business_id`:
  ```sql
  ALTER TABLE practitioners ENABLE ROW LEVEL SECURITY;
  ALTER TABLE practitioners FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant ON practitioners
    USING (business_id = current_setting('app.business_id')::bigint)
    WITH CHECK (business_id = current_setting('app.business_id')::bigint);
  ```
  The app sets `app.business_id` per transaction with `SET LOCAL` and connects as a non-superuser role without `BYPASSRLS`. On `businesses`, the policy is `id = current_setting(...)`. Public booking pages look up the business by `slug` through a separate narrow path.
- **Tenant-leading indexes.** Indexes for tenant queries should lead with `business_id` (e.g. `(business_id, practitioner_id, starts_at)`).
- **Exclusion constraint for overlaps.** The database, not application code, prevents double booking, and it is race-free. Cancelled and no-show rows are excluded so slots free up.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, which handles DST correctly.
- **Stored `ends_at`.** Duration can change later, so the end is computed from the service at booking time and kept on the row. Price and currency are snapshotted for the same reason.
- **Customers scoped per business.** The same person at two businesses is two rows. This avoids cross-tenant data leaks and keeps privacy simple. A global identity table can be added later if needed.
- **Identity bigint keys and `citext` emails.** Compact, ordered keys and case-insensitive uniqueness.
- **Soft delete and `is_active`.** `deleted_at` on every table keeps history valid and makes deletes reversible. `is_active` remains a separate, visible-but-unbookable state (e.g. a practitioner on leave), not a deletion.
- **Audit by trigger.** The database records every change with who, when, and before/after values, so no code path can bypass it. It also makes soft deletes and restores traceable.
- **Series as a rule plus real rows.** Occurrences are stored as appointments rather than computed on read. That keeps the exclusion constraint, per-occurrence status, payments and exceptions simple, at the cost of a generator job. `local_start_time` plus the business timezone keeps the wall-clock time stable across DST.
- **Payments as a ledger.** Rows are never updated except for `status`. Refunds are separate rows, so partial and multiple refunds work and the history stays auditable. Deposit amounts are snapshotted onto the appointment like price.
- **Idempotency key and provider ref.** Both guard against double charges and duplicate webhooks.
- **Not included (add when needed):** practitioners time off or blocked slots, multi-service appointments (an `appointment_services` join table), balance payments at the visit (the `payment_kind` enum can be extended), stored payment methods, cancellation-policy rules, reminders and notifications, and auth or users.

## Changelog

1. Initial schema: businesses, practitioners, services, customers, appointments, with double-booking prevented by an exclusion constraint.
2. Added `payments`, a ledger of deposits and refunds, plus deposit amounts on services and appointments.
3. Added customer tagging (`tags`, `customer_tags`). **Removed in step 7.**
4. Made every table scoped to a business, with composite foreign keys and an RLS recipe.
5. Renamed staff to practitioners everywhere.
6. Added soft deletes to every table and a trigger-written `audit_log`.
7. Dropped the tagging system.
8. Added recurring appointments (`appointment_series`).
9. Added the Indexes section.
