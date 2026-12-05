# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending','confirmed','completed','cancelled','no_show');

CREATE TYPE payment_status AS ENUM
  ('pending','succeeded','failed');
CREATE TYPE refund_status AS ENUM
  ('pending','succeeded','failed');
```

## businesses
| column | type | notes |
|---|---|---|
| id | bigint generated always as identity PK | |
| name | text not null | |
| slug | citext not null | public URL; unique where deleted_at is null |
| timezone | text not null default 'UTC' | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| address | text | |
| currency | char(3) not null default 'USD' | ISO 4217 |
| created_at, updated_at | timestamptz not null default now() | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete; cascades to all tenant rows |

## practitioners
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) on delete cascade | |
| name | text not null | |
| email | citext | unique per business (partial index where not null) |
| phone | text | |
| role | text not null default 'practitioner' | owner / admin / practitioner |
| active | boolean not null default true | |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete |
| | unique (id, business_id) | target for composite FKs |

## practitioner_working_hours
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| practitioner_id | bigint not null | composite FK `(practitioner_id, business_id)` → practitioners(id, business_id) on delete cascade |
| weekday | smallint not null check (weekday between 0 and 6) | 0 = Sunday |
| start_time, end_time | time not null | check end_time > start_time; local to business timezone |
| deleted_at | timestamptz | soft delete |

## services
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) on delete cascade | |
| name | text not null | |
| description | text | |
| duration_minutes | integer not null check (> 0) | |
| buffer_minutes | integer not null default 0 check (>= 0) | cleanup time after |
| price_cents | integer not null check (>= 0) | |
| deposit_cents | integer not null default 0 | check (deposit_cents between 0 and price_cents) |
| active | boolean not null default true | |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete |
| | unique (id, business_id) | |

## practitioner_services (many-to-many)
| column | type | notes |
|---|---|---|
| business_id | bigint not null | |
| practitioner_id | bigint not null | composite FK `(practitioner_id, business_id)` → practitioners, on delete cascade |
| service_id | bigint not null | composite FK `(service_id, business_id)` → services, on delete cascade |
| price_cents_override | integer | optional per-practitioner price |
| deleted_at | timestamptz | soft delete; re-adding clears it |
| | PK (practitioner_id, service_id) | |

## customers
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) on delete cascade | customers are scoped per business |
| name | text not null | |
| email | citext | unique per business where not null |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean not null default false | |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete |
| | unique (id, business_id) | |

## appointment_series (recurring appointments)
A series is the recurrence rule. Each occurrence is a real row in `appointments` (materialized ahead of time), so conflict checks, payments, reminders and cancellation work unchanged.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily','weekly','monthly');
```

| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) | |
| practitioner_id | bigint not null | composite FK `(practitioner_id, business_id)` → practitioners |
| service_id | bigint not null | composite FK → services |
| customer_id | bigint not null | composite FK → customers |
| freq | recurrence_freq not null | |
| interval_count | integer not null default 1 check (> 0) | every N days/weeks/months |
| weekdays | smallint[] | weekly only; 0 = Sunday; null = weekday of `start_date` |
| start_date | date not null | first occurrence, local date in business timezone |
| start_time | time not null | local wall-clock time, so 09:00 stays 09:00 across DST |
| duration_minutes | integer not null check (> 0) | snapshot of service duration + buffer at creation |
| until_date | date | inclusive end |
| max_occurrences | integer check (> 0) | check `until_date IS NOT NULL OR max_occurrences IS NOT NULL` (no endless series; keeps the horizon finite) |
| materialized_through | date not null | last local date for which occurrences exist |
| price_cents, deposit_cents | integer not null | defaults copied onto each occurrence |
| notes | text | |
| ended_at | timestamptz | set when the series is stopped; no occurrences generated after it |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete |
| | unique (id, business_id) | |

Occurrences are generated up to a rolling horizon (e.g. 12 weeks). A daily job extends `materialized_through` for active series, so "weekly forever" is not stored as unbounded rows. Monthly on day 31 clamps to the month's last day.

## appointments
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| practitioner_id | bigint not null | |
| service_id | bigint not null | |
| customer_id | bigint not null | |
| series_id | bigint | null for one-off bookings; composite FK `(series_id, business_id)` → appointment_series |
| occurrence_date | date | local date this occurrence was generated for; set iff `series_id` is set. Stays fixed if the occurrence is moved |
| is_exception | boolean not null default false | true once edited individually (moved, different practitioner, etc.); series edits skip these |
| starts_at | timestamptz not null | |
| ends_at | timestamptz not null | check (ends_at > starts_at) |
| status | appointment_status not null default 'pending' | |
| price_cents | integer not null | snapshot of price at booking |
| deposit_cents | integer not null default 0 | snapshot of deposit due at booking |
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete; use `status = cancelled` for normal cancellation |

Constraints:
```sql
FOREIGN KEY (practitioner_id,    business_id) REFERENCES practitioners(id, business_id),
FOREIGN KEY (service_id,  business_id) REFERENCES services(id, business_id),
FOREIGN KEY (customer_id, business_id) REFERENCES customers(id, business_id),
FOREIGN KEY (series_id, business_id) REFERENCES appointment_series(id, business_id),
FOREIGN KEY (business_id) REFERENCES businesses(id),
CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),

-- generation is idempotent; cancelled occurrences keep their row so they aren't recreated
UNIQUE (series_id, occurrence_date),

-- no double-booking a practitioner
EXCLUDE USING gist (
  practitioner_id WITH =,
  tstzrange(starts_at, ends_at) WITH &&
) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
```

Indexes: `(business_id, starts_at)`, `(practitioner_id, starts_at)`, `(customer_id, starts_at desc)`, `(series_id, starts_at) WHERE series_id IS NOT NULL`.

**Series operations** (each in one transaction):
- **Create:** insert the series, then one appointment per occurrence up to the horizon. Convert local `occurrence_date + start_time` to `timestamptz` in the business timezone. Each insert runs in a savepoint (or `ON CONFLICT DO NOTHING`, which also catches the exclusion constraint). Conflicting dates are skipped and returned to the user, who can book them manually or pick another time. Never fail the whole series on one clash.
- **Cancel one:** set that occurrence `status = cancelled`.
- **Cancel this and following:** set `ended_at`/`until_date` on the series, then cancel its future pending/confirmed occurrences.
- **Edit this and following:** end the old series at the split date and create a new series from that date (keeps history simple). Occurrences with `is_exception = true` are left alone.
- **Edit one:** update the appointment and set `is_exception = true`.
- **Deposits:** each occurrence carries its own `deposit_cents` and its own `payments`/`refunds`. Charge for the first occurrence at booking, and the rest as they come into the horizon, or per your policy. Not decided.

## payments (deposits taken)
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| appointment_id | bigint not null | composite FK `(appointment_id, business_id)` → appointments |
| amount_cents | integer not null check (> 0) | |
| currency | char(3) not null | copied from business at charge time |
| status | payment_status not null default 'pending' | |
| provider | text not null | e.g. `stripe` |
| provider_payment_id | text not null | unique `(provider, provider_payment_id)` |
| idempotency_key | text not null | unique `(business_id, idempotency_key)`; prevents double charge on retry |
| failure_reason | text | |
| paid_at | timestamptz | set when status = succeeded |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete; avoid for money rows (see Soft deletes) |

Needs `unique (id, business_id)` on payments and `appointments` for the composite FKs. `business_id` also has an FK → businesses(id). Index `(appointment_id)`.

## refunds
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| payment_id | bigint not null | composite FK `(payment_id, business_id)` → payments |
| amount_cents | integer not null check (> 0) | partial refunds allowed |
| status | refund_status not null default 'pending' | |
| reason | text | e.g. cancelled by customer |
| provider_refund_id | text | unique where not null |
| idempotency_key | text not null | unique `(business_id, idempotency_key)` |
| refunded_at | timestamptz | |
| created_at, updated_at | timestamptz | |
| deleted_at, deleted_by | timestamptz, bigint | soft delete; avoid for money rows (see Soft deletes) |

Total refunds must not exceed the payment. Enforce in the same transaction that inserts the refund: lock the payment row (`SELECT ... FOR UPDATE`), then check `sum(amount_cents)` of non-failed refunds + new amount <= `payments.amount_cents`.

## Soft deletes
Every table has `deleted_at timestamptz` (null = live). Tables with a single actor-facing delete also have `deleted_by bigint` (practitioner id). Rows are never `DELETE`d by the app.

- **Uniqueness becomes partial.** Every unique constraint or index on a business key gets `WHERE deleted_at IS NULL`: `businesses.slug`, `practitioners(business_id,email)`, `customers(business_id,email)`. Otherwise a deleted customer's email blocks re-creating them. Keep `unique (id, business_id)` unconditional (composite FK targets).
- **Join tables** (`practitioner_services`): PK stays `(a_id, b_id)`, so "re-add" is an upsert that sets `deleted_at = null`.
- **Exclusion constraint** ignores deleted appointments (shown above), so deleting frees the slot.
- **Cascades don't fire on soft delete.** Do it explicitly in one transaction (or an `AFTER UPDATE OF deleted_at` trigger): business → everything; practitioner → working hours, practitioner_services, their appointment_series (end them), and *future* pending/confirmed appointments (cancel them, don't just hide). The `ON DELETE CASCADE` FKs stay, and only fire on a hard purge.
- **Reads:** create `<table>_live` views (`WHERE deleted_at IS NULL`) and have the app query those, or add the predicate to every query. RLS can't do both tenant and live filtering without hiding rows from restore/admin screens, so keep RLS tenant-only. Add a partial index `(business_id) WHERE deleted_at IS NULL` on large tables.
- **Restore** = set `deleted_at = null`; fails naturally if a partial unique index now conflicts. Restoring a parent does not auto-restore children (cascaded rows share the parent's `deleted_at` timestamp, so you can restore them selectively).
- **Money rows** (`payments`, `refunds`) have the columns for uniformity, but a trigger should reject setting `deleted_at` on them. Financial records must stay visible for reconciliation. Drop the trigger if you disagree.
- **Hard purge** (GDPR erasure, retention): a separate admin role/job does a real `DELETE` after N days, and anonymizes `audit_log` snapshots for that customer.

## audit_log
One append-only table, filled by a generic trigger on every table above (not by app code, so nothing is missed).

| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| occurred_at | timestamptz not null default now() | |
| business_id | bigint | tenant key; for `businesses` rows it is the row's own id; indexed |
| table_name | text not null | |
| row_pk | text not null | `id` as text, or `a_id:b_id` for join tables |
| action | text not null check in ('insert','update','delete','soft_delete','restore') | derived from `deleted_at` transition |
| old_data | jsonb | null on insert |
| new_data | jsonb | null on hard delete |
| changed_columns | text[] | update only; excludes `updated_at` |
| actor_type | text | `practitioner` / `customer` / `system` / `webhook` |
| actor_id | bigint | |
| request_id | text | correlate with app logs |
| txid | bigint not null default txid_current() | groups cascaded changes |

Indexes: `(business_id, occurred_at desc)`, `(table_name, row_pk, occurred_at desc)`, `(actor_type, actor_id, occurred_at desc)`.

```sql
CREATE FUNCTION audit_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text; cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NEW; END IF;                       -- no-op update
    act := CASE WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
                ELSE 'update' END;
    SELECT array_agg(k) INTO cols FROM jsonb_object_keys(n) k
      WHERE k <> 'updated_at' AND n->k IS DISTINCT FROM o->k;
  ELSE act := lower(TG_OP); END IF;

  INSERT INTO audit_log(business_id, table_name, row_pk, action, old_data, new_data,
                        changed_columns, actor_type, actor_id, request_id)
  VALUES (CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint
               ELSE (r->>'business_id')::bigint END,
          TG_TABLE_NAME,
          COALESCE(r->>'id', concat_ws(':', r->>COALESCE(TG_ARGV[0],'id'), r->>TG_ARGV[1])),
          act, o, n, cols,
          current_setting('app.actor_type', true),
          NULLIF(current_setting('app.actor_id', true), '')::bigint,
          current_setting('app.request_id', true));
  RETURN COALESCE(NEW, OLD);
END $$;

-- per table (join tables pass their key columns):
CREATE TRIGGER trg_audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_trigger();
CREATE TRIGGER trg_audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_trigger('practitioner_id','service_id');

-- append-only
CREATE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER trg_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role;
```
The app sets context per transaction: `SET LOCAL app.actor_type/actor_id/request_id`. Enable RLS on `audit_log` with the same tenant policy (read-only to the app; inserts come from the trigger, which should be `SECURITY DEFINER` if the app role has no insert grant). The purge job needs a dedicated role that may bypass the immutability trigger.

Notes: audit rows store full row snapshots, so `customers` PII lands in the log; that's why the purge job must scrub it. Partition `audit_log` by month on `occurred_at` once it grows, and archive old partitions. Webhook-driven payment updates should set `actor_type = 'webhook'`.

## Indexes
Organised by query pattern. All partial indexes use `WHERE deleted_at IS NULL` unless noted, so soft-deleted rows don't bloat them. The unique constraints and the exclusion constraint above also act as indexes; don't duplicate them.

```sql
-- 1. Calendar view: a practitioner's (or the whole business's) appointments in a date range
--    The exclusion constraint's gist index also serves overlap queries on (practitioner_id, range).
CREATE INDEX appointments_practitioner_start ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_business_start ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;

-- 2. Customer history / "my bookings"
CREATE INDEX appointments_customer_start ON appointments (customer_id, starts_at DESC)
  WHERE deleted_at IS NULL;

-- 3. Pending-status work queues (confirm, reminders), small because most rows are completed
CREATE INDEX appointments_open_status ON appointments (business_id, starts_at)
  WHERE status IN ('pending','confirmed') AND deleted_at IS NULL;

-- 4. Availability search: working hours for a practitioner on a weekday
CREATE INDEX working_hours_lookup ON practitioner_working_hours (practitioner_id, weekday)
  WHERE deleted_at IS NULL;

-- 5. Who can perform a service (reverse direction of the PK)
CREATE INDEX practitioner_services_by_service ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;

-- 6. Customer lookup / search in the admin UI
--    (business_id, email) is already unique. Add name search:
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX customers_name_trgm ON customers USING gin (name gin_trgm_ops)
  WHERE deleted_at IS NULL;   -- also lets you add business_id with btree_gin if searches are always per tenant

-- 7. Recurring series: the daily extension job and per-series views
CREATE INDEX series_to_extend ON appointment_series (materialized_through)
  WHERE ended_at IS NULL AND deleted_at IS NULL;
CREATE INDEX appointments_series ON appointments (series_id, starts_at)
  WHERE series_id IS NOT NULL;      -- keep soft-deleted rows here so restore/cleanup can find them

-- 8. Payments and refunds: by appointment, and reconciliation of pending items
CREATE INDEX payments_appointment ON payments (appointment_id);
CREATE INDEX refunds_payment ON refunds (payment_id);
CREATE INDEX payments_pending ON payments (created_at) WHERE status = 'pending';  -- stuck-payment sweeper
```

Webhook lookups use the existing unique `(provider, provider_payment_id)` and `provider_refund_id` indexes.

**Foreign keys:** Postgres does not index FK columns. Every composite FK `(x_id, business_id)` that is used for joins or cascades needs an index starting with `x_id`. The ones above cover `practitioner_id`, `customer_id`, `series_id`, `appointment_id` and `payment_id`. Add `appointments (service_id)` only if you report by service, or if services are hard-deleted.

**Tenant leading column:** the per-tenant list screens use `(business_id, ...)` indexes. Lookups by a globally unique id (`practitioner_id`, `customer_id`) don't need `business_id` in the index.

**audit_log** indexes are listed in its section.

**Not worth adding yet:** an index on `status` alone (low cardinality), `created_at` on most tables, or GIN on `weekdays`. Check `pg_stat_user_indexes` after launch and drop unused ones.

## Rationale
- **Tenant isolation:** every table except `businesses` itself (whose `id` is the tenant key) carries a `business_id not null` column directly, including join tables. Every cross-table FK is composite `(x_id, business_id)` → `x(id, business_id)`, so a row can't reference another tenant's data. Every tenant table has an index leading with `business_id`, and all uniqueness (email, idempotency key) is per business.
- **Row-level security:** enable on every tenant table with `USING (business_id = current_setting('app.business_id')::bigint)`. The app runs `SET LOCAL app.business_id = ...` per transaction. Use `FORCE ROW LEVEL SECURITY` if the app role owns the tables.
- **No double-booking in the database:** the exclusion constraint on `tstzrange` enforces it under concurrency, which app-level checks can't. Cancelled, completed and no-show rows are excluded, so slots free up on cancel.
- **`timestamptz` everywhere:** instants are stored in UTC. The business `timezone` is used to render times and to interpret `practitioner_working_hours`, which are local wall-clock times (this keeps DST correct).
- **Snapshot `price_cents` and `ends_at`:** later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived so the range constraint can use it.
- **Money as integer cents:** no float rounding. Currency lives on the business.
- **`practitioner_services`:** a join table, because not every practitioner performs every service. It also allows per-practitioner price overrides.
- **Customers per business:** simpler privacy and GDPR deletion. If you later want a cross-business identity, add a `users` table and a nullable `customers.user_id`.
- **Enums vs. text:** status is an enum for integrity. Practitioner role is text so it's cheap to extend. Switch it to an enum or a lookup table if it stabilises.
- **Soft deactivation (`active`)** on practitioners and services preserves appointment history, since appointment FKs are not cascading.
- **Payments:** separate `payments` and `refunds` tables, not a signed ledger, so each maps 1:1 to a provider object and supports partial refunds. Status comes from provider webhooks. Idempotency keys make retries safe. Amounts are never updated after creation. Net paid = succeeded payments − succeeded refunds. No card data is stored, only provider ids.
- **Recurring appointments:** a rule table plus materialized occurrences, rather than computing occurrences on the fly. The existing exclusion constraint then prevents double-booking with no extra logic, and payments, status and audit all attach to a real row. The rule stores local date and time, not an instant, so DST doesn't shift occurrences. The horizon bounds row count. Rules are a simplified RRULE (freq, interval, weekdays, end); switch to an RFC 5545 `rrule` text column if you need more patterns (e.g. "second Tuesday").
- **Not included (add when needed):** time off / holidays (`practitioner_time_off`, which should also block series generation), reminders, auth/users.

## Changelog
1. Initial schema: businesses, practitioners, services, customers, appointments (plus working hours and `practitioner_services`).
2. Payments: deposits, `payments` and `refunds` tables.
3. Tagging: requested, then withdrawn ("we're not doing that"). Not in the design; no `tags` or `customer_tags` tables remain.
4. Multi-tenant: `business_id` and composite FKs on every table, per-business idempotency keys, RLS.
5. Recurring appointments: `appointment_series` and materialized occurrences.
6. Soft deletes and `audit_log`.
7. Indexes by query pattern.
