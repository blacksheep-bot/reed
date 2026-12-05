# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` on every table (omitted below for brevity), money as integer minor units.

Tenancy rule: every table except `businesses` (the tenant root) has `business_id uuid not null references businesses`. Each parent table (`practitioners`, `services`, `customers`, `tags`, `appointments`, `payments`) is unique on (`id`, `business_id`), and every child references its parents with composite FKs that include `business_id`, so a row can never point at another business's data. Put `business_id` first in indexes and in uniqueness constraints. Optionally add row-level security per table, e.g. `using (business_id = current_setting('app.business_id')::uuid)`, with the app setting it per request.

Extensions: `btree_gist` (for the double-booking constraint), `citext` (case-insensitive email).

## businesses and practitioners

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | not null |
| slug | citext | unique, used in public booking URLs |
| timezone | text | not null, IANA name e.g. `Europe/London` |
| currency | char(3) | not null, ISO 4217 |
| email | citext | |
| phone | text | |
| is_active | boolean | not null default true |

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| is_bookable | boolean | not null default true |
| deleted_at | timestamptz | soft delete |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | not null, composite FK (`practitioner_id`, `business_id`) to practitioners |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |

## services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | not null default 0, cleanup time after |
| price_cents | integer | check >= 0 |
| is_active | boolean | not null default true |

**practitioner_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | composite FK (`practitioner_id`, `business_id`) to practitioners |
| service_id | uuid | composite FK (`service_id`, `business_id`) to services |
| price_cents_override | integer | nullable |

PK is (`practitioner_id`, `service_id`). The composite FKs guarantee both sides belong to the same business.

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business where not null |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | not null default false |
| deleted_at | timestamptz | soft delete / anonymisation |

## customer tags

Tags are defined per business and attached to customers through a join table, so a business can rename or recolour a tag in one place.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | citext | not null, case-insensitive, unique per business |
| color | text | optional, e.g. `#ff8800` |
| description | text | |
| deleted_at | timestamptz | soft delete |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | uuid | FK customers, not null |
| tag_id | uuid | FK tags, not null |
| business_id | uuid | not null, denormalised for tenant safety |
| tagged_by | uuid | FK practitioners, nullable |
| created_at | timestamptz | not null default now() |

PK is (`customer_id`, `tag_id`).

```sql
alter table tags add constraint tags_name_uq unique (business_id, name);
alter table tags add constraint tags_id_business_uq unique (id, business_id);

-- customers needs unique (id, business_id) as well (see appointments)
alter table customer_tags
  add foreign key (customer_id, business_id) references customers (id, business_id),
  add foreign key (tag_id, business_id) references tags (id, business_id);

-- "all customers with tag X"
create index customer_tags_tag_idx on customer_tags (tag_id, customer_id);
```

Composite FKs mean a customer can't be given another business's tag. Deleting a tag is a soft delete, and the app hides soft-deleted tags. Hard-deleting one cascades to its `customer_tags` rows.

## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | FK practitioners, not null |
| service_id | uuid | FK services, not null |
| customer_id | uuid | FK customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | snapshot of price at booking time |
| customer_notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |

Prevent double-booking a practitioner at the database level:

```sql
alter table appointments add constraint no_practitioner_overlap
  exclude using gist (
    practitioner_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('booked'));
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at desc)`.

Tenant safety: `practitioners`, `services`, `customers` are unique on (`id`, `business_id`), and `appointments` uses composite FKs to them so a row can't reference another business's practitioner, service or customer. `appointments` is itself unique on (`id`, `business_id`) so `payments` can reference it the same way, as can `payments.refund_of_id` to `payments (id, business_id)`.

## payments (deposits and refunds)

One ledger table: every money movement is an immutable row. A deposit is a `charge`, a refund is a `refund` row pointing at the charge it reverses. Balances are derived, never stored.

**payments**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| appointment_id | uuid | FK appointments, not null |
| customer_id | uuid | FK customers, not null |
| kind | text | check in (`deposit`,`balance`,`refund`) |
| refund_of_id | uuid | FK payments, required when `kind = 'refund'`, null otherwise |
| amount_cents | integer | check > 0, always positive; `kind` gives the direction |
| currency | char(3) | not null, must match `businesses.currency` |
| status | text | check in (`pending`,`succeeded`,`failed`) |
| provider | text | e.g. `stripe` |
| provider_payment_id | text | processor's charge/refund id |
| idempotency_key | text | unique, prevents duplicate charges/refunds on retry |
| refund_reason | text | |
| failure_reason | text | |

Constraints:

```sql
alter table payments add constraint refund_link check (
  (kind = 'refund') = (refund_of_id is not null)
);
create unique index payments_provider_id_uq
  on payments (provider, provider_payment_id) where provider_payment_id is not null;
create index payments_appointment_idx on payments (appointment_id);
```

Add to **services**: `deposit_cents integer not null default 0 check (deposit_cents >= 0)`. Snapshot it on **appointments** as `deposit_cents` (like `price_cents`), so later service edits don't change what was owed.

Refund cap: total succeeded refunds against a charge must not exceed that charge. Enforce in a transaction that locks the charge row (`select ... for update`) before inserting the refund, or with a constraint trigger.

Derived amounts:

```sql
select
  sum(amount_cents) filter (where kind in ('deposit','balance') and status = 'succeeded') as paid_cents,
  sum(amount_cents) filter (where kind = 'refund' and status = 'succeeded') as refunded_cents
from payments where appointment_id = $1;
```

Refund policy (for example, full refund if cancelled 24h or more before `starts_at`) lives in application code. The table only records what happened.

## Rationale

- **Overlap exclusion constraint:** a gist exclusion on `practitioner_id` plus a time range makes double-booking impossible even under concurrent requests. App-level checks alone race. Cancelled and no-show rows are excluded so slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC. Working hours are local `time` values, interpreted in `businesses.timezone`, so DST changes behave correctly.
- **Stored `ends_at`:** it is derived from service duration at booking time. If a service's duration changes later, existing appointments keep their original length. `price_cents` is snapshotted for the same reason.
- **Customers per business:** the same person at two businesses is two rows. This keeps tenant isolation simple and avoids sharing personal data across businesses. A global identity table can be added later.
- **`practitioner_services` join table:** it models which practitioners perform which services, with optional per-practitioner pricing.
- **Soft deletes on practitioners and customers:** history stays intact for past appointments. Use anonymisation for erasure requests.
- **`text` plus check constraints instead of enums:** easier to evolve than Postgres enum types.
- **Append-only payment ledger:** refunds are separate rows linked to the original charge, so partial and multiple refunds work and history is auditable. The unique `idempotency_key` and provider id guard against double charges and duplicate webhooks.
- **Deliberately left out:** time off and holidays (add a `practitioner_time_off` table with a range type), multi-service or group appointments (add an `appointment_items` table), reminders, and auth or user accounts for practitioners.
