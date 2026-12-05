# Bookings app: Postgres schema

Multi-tenant schema: every row hangs off a `business`, enforced by composite FKs and row-level security (see Tenant scoping). Needs extensions `btree_gist` and `citext`. IDs are `uuid` (`gen_random_uuid()`), timestamps are `timestamptz`, money is integer cents.

## Tenant scoping

`businesses` is the tenant root, so it is scoped by its own `id`. Every other table carries `business_id uuid NOT NULL REFERENCES businesses(id)`, and it is the leading column of its indexes and unique constraints.

| Table | Scoped by | Tenant-safe because |
|---|---|---|
| practitioners, services, customers, customer_tags | `business_id` | each has `UNIQUE (business_id, id)` as a target for composite FKs |
| practitioner_services, practitioner_working_hours, practitioner_time_off | `business_id` | composite FKs to `practitioners` and `services` |
| customer_tag_assignments | `business_id` | composite FKs to `customers`, `customer_tags`, `practitioners` |
| appointments | `business_id` | composite FKs to `practitioners`, `services`, `customers`; `UNIQUE (business_id, id)` |
| payments | `business_id` | composite FKs to `appointments`, `customers`; `UNIQUE (business_id, id)` |
| refunds | `business_id` | composite FK to `payments` |

**Two layers of enforcement**

1. **Composite FKs** stop a row from pointing at another tenant's row. They hold even if application code has a bug.
2. **Row-level security** stops queries from reading or writing another tenant's rows. Apply the same policy to every table except `businesses`:

```sql
ALTER TABLE practitioners ENABLE ROW LEVEL SECURITY;
ALTER TABLE practitioners FORCE ROW LEVEL SECURITY;   -- applies to the table owner too
CREATE POLICY tenant_isolation ON practitioners
  USING      (business_id = current_setting('app.business_id', true)::uuid)
  WITH CHECK (business_id = current_setting('app.business_id', true)::uuid);
-- repeat for services, customers, customer_tags, customer_tag_assignments,
-- practitioner_services, practitioner_working_hours, practitioner_time_off, appointments, payments, refunds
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
- Don't use `ON DELETE SET NULL` on a composite FK such as `assigned_by_practitioner_id`. It would also null `business_id`, which is `NOT NULL`. Use `ON DELETE SET NULL (assigned_by_practitioner_id)` on Postgres 15+, or leave the default `NO ACTION` and deactivate practitioners instead of deleting them.
- `payments.provider_payment_id` and `refunds.provider_refund_id` stay globally unique on `(provider, id)`. Provider IDs are already unique across tenants, and webhooks arrive without a tenant, so the webhook handler looks up the row to find the tenant.

## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | NOT NULL |
| slug | citext | UNIQUE, NOT NULL (public booking URL) |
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
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text | CHECK in (`owner`,`admin`,`provider`) |
| is_bookable | boolean | NOT NULL, default true |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| | | UNIQUE (business_id, id) for composite FKs |

**practitioner_services** (which practitioners perform which service)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| price_cents | integer | optional override, CHECK >= 0 |
| | | PK (business_id, practitioner_id, service_id) |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| weekday | smallint | CHECK 0–6 |
| start_time, end_time | time | CHECK end_time > start_time |

**practitioner_time_off**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| during | tstzrange | NOT NULL |
| reason | text | |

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
| | | UNIQUE (business_id, id) |

## customers

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | partial UNIQUE (business_id, email) WHERE email IS NOT NULL |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | NOT NULL, default false |
| created_at / updated_at | timestamptz | |
| | | UNIQUE (business_id, id) |

Customers are per business, not global, so one person booking at two businesses gets two rows and neither business sees the other's data.

## customer_tags, customer_tag_assignments

Tags are defined once per business and then attached to customers through a join table, so renaming or recoloring a tag changes it everywhere and a customer can carry many tags.

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | citext | NOT NULL, CHECK `length(btrim(name)) BETWEEN 1 AND 50`, UNIQUE (business_id, name) so "VIP" and "vip" are one tag |
| color | text | optional, CHECK `color ~ '^#[0-9a-fA-F]{6}$'` |
| description | text | |
| created_at / updated_at | timestamptz | NOT NULL, default `now()` |
| | | UNIQUE (business_id, id) for composite FKs |

**customer_tag_assignments**

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| customer_id | uuid | composite FK (business_id, customer_id), ON DELETE CASCADE |
| tag_id | uuid | composite FK (business_id, tag_id), ON DELETE CASCADE |
| assigned_by_practitioner_id | uuid | composite FK (business_id, practitioner_id), null if automatic or imported |
| created_at | timestamptz | NOT NULL, default `now()` |
| | | PK (customer_id, tag_id) |

Indexes: the PK serves "tags for a customer". Add `(tag_id, customer_id)` for "all customers with this tag".

Typical queries:

```sql
-- customers with ALL of the given tags
SELECT c.*
FROM customers c
JOIN customer_tag_assignments a ON a.customer_id = c.id
JOIN customer_tags t ON t.id = a.tag_id
WHERE c.business_id = $1 AND t.name = ANY($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);
```

Because the composite FKs include `business_id`, a customer can't be given another business's tag. Deleting a tag removes its assignments, and deleting a customer removes theirs.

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
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at / updated_at | timestamptz | |
| | | UNIQUE (business_id, id), the target of the payments composite FK |

Double-booking guard:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));
```

Indexes: `(business_id, starts_at)`, `(business_id, customer_id, starts_at DESC)`. The exclusion constraint already indexes `(practitioner_id, time range)`.

## payments, refunds

Deposits are `payments` rows tied to an appointment. Refunds are separate rows tied to a payment, so a payment can be refunded in parts and the history is kept. Rows are never updated to "undo" money movement and never deleted.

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

## Rationale

- **Tenant isolation:** `business_id` is on every table except `businesses`, the tenant root. Child tables use composite FKs `(business_id, x_id)`, so an appointment can't link a practitioner from one business to a customer from another. Row-level security on top means a query can't see or write another tenant's rows even if it forgets a `WHERE business_id = ...`.
- **No double-booking in the app layer:** the `EXCLUDE ... gist` constraint makes Postgres reject overlapping active appointments for a practitioner, even under concurrent inserts. Cancelled and completed rows are excluded, so slots free up.
- **Time:** `timestamptz` everywhere, with the IANA zone stored on `businesses`. Convert to local time at the edge, which keeps recurring weekly hours correct across DST.
- **Snapshots:** `appointments.price_cents` and the stored `ends_at` don't change if the service is edited later. Duration is applied once at booking time.
- **Practitioners ↔ services:** many-to-many through `practitioner_services`, with an optional per-practitioner price.
- **Availability:** weekly hours plus a time-off range table. Open slots are computed by subtracting appointments and time off from working hours. They aren't stored.
- **Money:** integer cents plus a currency code, so there are no float rounding problems.
- **Text enums:** `text` + `CHECK` for status and role, which is easier to migrate than native enums.
- **Soft delete / active flags:** history is preserved, because appointments reference practitioners and services that may be retired.
- **Tags:** a per-business `customer_tags` table plus a join table, rather than a `text[]` column on `customers`. Renames and recolors happen in one place, tags are unique case-insensitively, and the composite FKs keep tags inside their business.
- **Left out for now:** practitioner login/auth, recurring appointments, multi-location, and reminders. Each is an additive table later.
