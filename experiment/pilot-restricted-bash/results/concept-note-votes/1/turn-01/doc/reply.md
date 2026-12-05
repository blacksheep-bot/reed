# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` on every table (omitted below for brevity), money as integer minor units.

Extensions: `btree_gist` (for the double-booking constraint), `citext` (case-insensitive email).

## businesses and staff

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

**staff**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| is_bookable | boolean | not null default true |
| deleted_at | timestamptz | soft delete |

**staff_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| staff_id | uuid | FK staff, not null |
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

**staff_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| staff_id | uuid | FK staff |
| service_id | uuid | FK services |
| price_cents_override | integer | nullable |

PK is (`staff_id`, `service_id`).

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

## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| staff_id | uuid | FK staff, not null |
| service_id | uuid | FK services, not null |
| customer_id | uuid | FK customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | snapshot of price at booking time |
| customer_notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |

Prevent double-booking a staff member at the database level:

```sql
alter table appointments add constraint no_staff_overlap
  exclude using gist (
    staff_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('booked'));
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at desc)`.

Tenant safety: make `staff`, `services`, `customers` unique on (`id`, `business_id`) and use composite FKs from `appointments` so a row can't reference another business's staff or customer.

## Rationale

- **Overlap exclusion constraint:** a gist exclusion on `staff_id` plus a time range makes double-booking impossible even under concurrent requests. App-level checks alone race. Cancelled and no-show rows are excluded so slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC. Working hours are local `time` values, interpreted in `businesses.timezone`, so DST changes behave correctly.
- **Stored `ends_at`:** it is derived from service duration at booking time. If a service's duration changes later, existing appointments keep their original length. `price_cents` is snapshotted for the same reason.
- **Customers per business:** the same person at two businesses is two rows. This keeps tenant isolation simple and avoids sharing personal data across businesses. A global identity table can be added later.
- **`staff_services` join table:** it models which staff perform which services, with optional per-staff pricing.
- **Soft deletes on staff and customers:** history stays intact for past appointments. Use anonymisation for erasure requests.
- **`text` plus check constraints instead of enums:** easier to evolve than Postgres enum types.
- **Deliberately left out:** time off and holidays (add a `staff_time_off` table with a range type), multi-service or group appointments (add an `appointment_items` table), payments, reminders, and auth or user accounts for staff.
