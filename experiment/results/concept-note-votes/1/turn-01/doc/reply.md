# Bookings app: Postgres schema

Multi-tenant: every row hangs off `businesses`. Uses `uuid` keys, `timestamptz` for instants, and an exclusion constraint to prevent double-booking.

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails
```

## Businesses and staff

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

**staff**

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

**staff_working_hours** (weekly recurring availability)

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| staff_id | uuid NOT NULL FK → staff | |
| weekday | smallint NOT NULL | CHECK 0–6 |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

**staff_time_off**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| staff_id | uuid NOT NULL FK → staff | |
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

**staff_services** (who can perform what; many-to-many)

| column | type | notes |
|---|---|---|
| staff_id | uuid NOT NULL FK → staff | |
| service_id | uuid NOT NULL FK → services | |
| price_cents_override | integer | null = use service price |
| | | PRIMARY KEY (staff_id, service_id) |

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
| business_id | uuid NOT NULL | |
| staff_id | uuid NOT NULL | composite FK (business_id, staff_id) → staff |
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

No double-booking a staff member:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_staff_overlap
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at DESC)`, `(staff_id, starts_at)`.

## Rationale

- **Tenant isolation in the schema.** Child tables carry `business_id` and use composite FKs `(business_id, id)`, so an appointment can't link a staff member, service or customer from a different business. This also makes row-level security simple.
- **Exclusion constraint over app-level checks.** The `EXCLUDE ... gist` constraint makes double-booking impossible even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **Snapshots on appointments.** `ends_at`, `price_cents` and `currency` are copied at booking time. Later edits to a service won't rewrite history.
- **`timestamptz` plus a business timezone.** Instants are stored in UTC. Recurring working hours are local `time` values interpreted in `businesses.timezone`, which keeps them correct across DST.
- **Money as integer cents** avoids float rounding. Currency is stored per row.
- **`staff_services` join table** lets each provider offer a subset of services, with optional price overrides.
- **Customers per business.** The same person at two businesses is two rows. This avoids cross-tenant data sharing. A global identity can be added later.
- **Text + CHECK for status** is easier to evolve than a Postgres enum, since adding a value is a constraint change rather than a type migration.
- **Left out on purpose:** payments, recurring appointments, multi-service bookings, reminders and auth/users. A `appointment_services` join table is the usual next step if one booking needs several services.
