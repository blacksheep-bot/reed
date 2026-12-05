# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a business. Tables: `businesses`, `staff`, `services`, `staff_services`, `staff_working_hours`, `customers`, `appointments`.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | `default gen_random_uuid()` |
| name | text NOT NULL | |
| slug | citext NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz NOT NULL | `default now()` |
| deleted_at | timestamptz | soft delete |

## staff, services, staff_services, staff_working_hours

**staff**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in ('owner','manager','provider') |
| is_active | boolean NOT NULL | default true |
| created_at | timestamptz NOT NULL | |
| | | UNIQUE (business_id, id) for composite FKs |

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, CHECK >= 0 |
| price_cents | integer NOT NULL | CHECK >= 0 |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |

**staff_services** (which staff can perform which service)

| Column | Type | Notes |
|---|---|---|
| staff_id | uuid NOT NULL | PK (staff_id, service_id) |
| service_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to staff and services |

**staff_working_hours**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id, staff_id | uuid NOT NULL | composite FK to staff |
| weekday | smallint NOT NULL | CHECK 0–6 (0 = Sunday) |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

## customers and appointments

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| created_at | timestamptz NOT NULL | |

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | |
| staff_id | uuid NOT NULL | composite FK (business_id, staff_id) → staff |
| service_id | uuid NOT NULL | composite FK → services |
| customer_id | uuid NOT NULL | composite FK → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at |
| status | text NOT NULL | CHECK in ('pending','confirmed','completed','cancelled','no_show'); default 'confirmed' |
| price_cents | integer NOT NULL | snapshot of price at booking time |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL | |

Key constraint and indexes:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_staff_overlap
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
```

## Rationale

- **Tenant isolation:** `business_id` is on every table, and child tables use composite FKs like `(business_id, staff_id)`. A row can't reference a staff member, service or customer from a different business. It also makes row-level security simple.
- **No double booking in the database:** the exclusion constraint on `staff_id` plus a time range rejects overlapping active appointments, even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **timestamptz for instants, `time` for working hours:** appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled correctly.
- **Stored `ends_at`:** it is computed from duration (plus any buffer) at booking time. Later service edits don't move existing appointments, and range queries stay simple.
- **Price snapshot:** changing a service's price doesn't rewrite history.
- **Money as integer cents plus currency:** no float rounding.
- **UUID keys:** safe to expose in URLs and APIs. Swap to `bigint generated always as identity` if you prefer smaller indexes.
- **citext emails:** case-insensitive uniqueness without lowercasing in app code.
- **Customers per business:** the same person at two businesses gets two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need logins.
- **Not included (add as needed):** time off and holidays (`staff_time_off`), payments, reminders and notifications, service categories, multiple locations.
