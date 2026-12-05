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

## practitioner_services (who can perform what)
| column | type | notes |
|---|---|---|
| business_id | bigint NOT NULL | |
| practitioner_id | bigint NOT NULL | composite FK `(business_id, practitioner_id)` → practitioners |
| service_id | bigint NOT NULL | composite FK `(business_id, service_id)` → services |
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

## tags
Labels a business defines once and applies to customers (e.g. `VIP`, `allergy`, `newsletter`).

| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | citext NOT NULL | UNIQUE (business_id, name), so tag names are case-insensitive per business |
| color | text | optional display colour, e.g. `#ff8800` |
| created_at | timestamptz NOT NULL default now() | |

## customer_tags
| column | type | notes |
|---|---|---|
| business_id | bigint NOT NULL | |
| customer_id | bigint NOT NULL | composite FK `(business_id, customer_id)` → customers |
| tag_id | bigint NOT NULL | composite FK `(business_id, tag_id)` → tags |
| created_at | timestamptz NOT NULL default now() | |
| | PRIMARY KEY (customer_id, tag_id) | |

Index `(tag_id, customer_id)` for "all customers with tag X". Composite FKs stop a customer from getting another business's tag. Deleting a customer or tag cascades to its `customer_tags` rows.

Add `UNIQUE (business_id, id)` to `appointments` and `payments` too, as FK targets.

## appointments
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint NOT NULL | |
| practitioner_id | bigint NOT NULL | |
| service_id | bigint NOT NULL | |
| customer_id | bigint NOT NULL | |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL CHECK (> starts_at) | |
| status | appointment_status NOT NULL default 'pending' | |
| price_cents | integer NOT NULL | snapshot at booking time |
| deposit_cents | integer NOT NULL default 0 | snapshot of deposit due |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL default now() | |

Constraints:
- Composite FKs `(business_id, practitioner_id)`, `(business_id, service_id)`, `(business_id, customer_id)` → the `UNIQUE (business_id, id)` keys, so an appointment can never mix tenants.
- No double booking per practitioner:
  ```sql
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
  ```
- Indexes: `(business_id, starts_at)`, `(practitioner_id, starts_at)`, `(customer_id, starts_at)`.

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

## Rationale
- **Multi-tenant by `business_id`.** `businesses` is the tenant root. Every other table (practitioners, services, practitioner_services, practitioner_working_hours, customers, tags, customer_tags, appointments, payments) has `business_id NOT NULL`, and composite FKs `(business_id, x_id)` enforce that related rows belong to the same business. Every tenant-owned table has `UNIQUE (business_id, id)` as an FK target.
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
- **Tags as a per-business table plus join table.** Renaming or recolouring a tag is one row update, and filtering by tag is an indexed lookup. This is better than a `text[]` column on customers, which allows typos and duplicates.
- **Identity bigint keys and `citext` emails.** Compact, ordered keys and case-insensitive uniqueness.
- **Soft delete and `is_active`.** Historical appointments keep valid references, so use deactivation instead of deleting practitioners or services.
- **Payments as a ledger.** Rows are never updated except for `status`. Refunds are separate rows, so partial and multiple refunds work and the history stays auditable. Deposit amounts are snapshotted onto the appointment like price.
- **Idempotency key and provider ref.** Both guard against double charges and duplicate webhooks.
- **Not included (add when needed):** practitioners time off or blocked slots, multi-service appointments (an `appointment_services` join table), balance payments at the visit (the `payment_kind` enum can be extended), stored payment methods, cancellation-policy rules, reminders and notifications, and auth or users.
