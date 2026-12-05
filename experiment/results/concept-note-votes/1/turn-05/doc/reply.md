# Bookings app: Postgres schema

Multi-tenant: `businesses` is the tenant root, and every other table carries a `business_id NOT NULL`. Every foreign key between tenant tables is composite `(business_id, id)`, so a row can never reference another business's data. Uses `uuid` keys, `timestamptz` for instants, and an exclusion constraint to prevent double-booking.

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

## Customer tags

Tags are defined per business and attached to customers through a join table. Tag names are unique per business, case-insensitively.

**tags**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | citext NOT NULL | UNIQUE (business_id, name) |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz NOT NULL | default `now()` |

**customer_tags** (many-to-many)

| column | type | notes |
|---|---|---|
| business_id | uuid NOT NULL | |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers, ON DELETE CASCADE |
| tag_id | uuid NOT NULL | composite FK (business_id, tag_id) → tags, ON DELETE CASCADE |
| created_at | timestamptz NOT NULL | default `now()` |
| | | PRIMARY KEY (customer_id, tag_id) |

The composite FKs mean a customer can only get a tag from their own business. Index `(tag_id, customer_id)` to answer "all customers with tag X".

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

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at DESC)`, `(practitioner_id, starts_at)`.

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

Index: `(appointment_id)`, `(refund_of)`.

## Rationale

- **Tenant isolation in the schema.** Every table except `businesses` itself carries `business_id NOT NULL`, including the join and child tables (`practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `customer_tags`, `payments`). All cross-table FKs are composite `(business_id, id)`, so nothing can link across businesses. Indexes on tenant tables should lead with `business_id`.
- **Row-level security as a backstop.** Enable RLS on every tenant table with a policy like `USING (business_id = current_setting('app.business_id')::uuid)`, and have the app `SET LOCAL app.business_id` per transaction. The app role must not own the tables or have `BYPASSRLS`.
- **Exclusion constraint over app-level checks.** The `EXCLUDE ... gist` constraint makes double-booking impossible even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **Snapshots on appointments.** `ends_at`, `price_cents` and `currency` are copied at booking time. Later edits to a service won't rewrite history.
- **`timestamptz` plus a business timezone.** Instants are stored in UTC. Recurring working hours are local `time` values interpreted in `businesses.timezone`, which keeps them correct across DST.
- **Money as integer cents** avoids float rounding. Currency is stored per row.
- **`practitioner_services` join table** lets each provider offer a subset of services, with optional price overrides.
- **Customers per business.** The same person at two businesses is two rows. This avoids cross-tenant data sharing. A global identity can be added later.
- **Text + CHECK for status** is easier to evolve than a Postgres enum, since adding a value is a constraint change rather than a type migration.
- **Append-only payment ledger.** Deposits and refunds are separate rows; `appointments.payment_status` is just a cached summary. An idempotency key and a unique gateway id guard against double charges and refunds.
- **Left out on purpose:** card data (the gateway holds it), tax/invoicing, recurring appointments, multi-service bookings, reminders and auth/users. A `appointment_services` join table is the usual next step if one booking needs several services.
