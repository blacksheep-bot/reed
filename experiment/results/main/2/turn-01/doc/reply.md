# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending','confirmed','completed','cancelled','no_show');
```

## businesses
| column | type | notes |
|---|---|---|
| id | bigint generated always as identity PK | |
| name | text not null | |
| slug | citext not null unique | public URL |
| timezone | text not null default 'UTC' | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| address | text | |
| currency | char(3) not null default 'USD' | ISO 4217 |
| created_at, updated_at | timestamptz not null default now() | |

## staff
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) on delete cascade | |
| name | text not null | |
| email | citext | unique per business (partial index where not null) |
| phone | text | |
| role | text not null default 'staff' | owner / admin / staff |
| active | boolean not null default true | |
| created_at, updated_at | timestamptz | |
| | unique (id, business_id) | target for composite FKs |

## staff_working_hours
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| staff_id | bigint not null FK → staff(id) on delete cascade | |
| weekday | smallint not null check (weekday between 0 and 6) | 0 = Sunday |
| start_time, end_time | time not null | check end_time > start_time; local to business timezone |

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
| active | boolean not null default true | |
| created_at, updated_at | timestamptz | |
| | unique (id, business_id) | |

## staff_services (many-to-many)
| column | type | notes |
|---|---|---|
| staff_id | bigint FK → staff(id) on delete cascade | |
| service_id | bigint FK → services(id) on delete cascade | |
| price_cents_override | integer | optional per-staff price |
| | PK (staff_id, service_id) | |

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
| | unique (id, business_id) | |

## appointments
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| staff_id | bigint not null | |
| service_id | bigint not null | |
| customer_id | bigint not null | |
| starts_at | timestamptz not null | |
| ends_at | timestamptz not null | check (ends_at > starts_at) |
| status | appointment_status not null default 'pending' | |
| price_cents | integer not null | snapshot of price at booking |
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at, updated_at | timestamptz | |

Constraints:
```sql
FOREIGN KEY (staff_id,    business_id) REFERENCES staff(id, business_id),
FOREIGN KEY (service_id,  business_id) REFERENCES services(id, business_id),
FOREIGN KEY (customer_id, business_id) REFERENCES customers(id, business_id),
FOREIGN KEY (business_id) REFERENCES businesses(id),

-- no double-booking a staff member
EXCLUDE USING gist (
  staff_id WITH =,
  tstzrange(starts_at, ends_at) WITH &&
) WHERE (status IN ('pending','confirmed'))
```

Indexes: `(business_id, starts_at)`, `(staff_id, starts_at)`, `(customer_id, starts_at desc)`.

## Rationale
- **Tenant isolation:** every table carries `business_id` (directly or via parent). Composite FKs `(id, business_id)` on appointments make it impossible to link a staff member, service or customer from a different business.
- **No double-booking in the database:** the exclusion constraint on `tstzrange` enforces it under concurrency, which app-level checks can't. Cancelled, completed and no-show rows are excluded, so slots free up on cancel.
- **`timestamptz` everywhere:** instants are stored in UTC. The business `timezone` is used to render times and to interpret `staff_working_hours`, which are local wall-clock times (this keeps DST correct).
- **Snapshot `price_cents` and `ends_at`:** later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived so the range constraint can use it.
- **Money as integer cents:** no float rounding. Currency lives on the business.
- **`staff_services`:** a join table, because not every staff member performs every service. It also allows per-staff price overrides.
- **Customers per business:** simpler privacy and GDPR deletion. If you later want a cross-business identity, add a `users` table and a nullable `customers.user_id`.
- **Enums vs. text:** status is an enum for integrity. Staff role is text so it's cheap to extend. Switch it to an enum or a lookup table if it stabilises.
- **Soft deactivation (`active`)** on staff and services preserves appointment history, since appointment FKs are not cascading.
- **Not included (add when needed):** time off / holidays (`staff_time_off`), payments, reminders, recurring appointments, auth/users, audit log. Row-level security keyed on `business_id` is a good fit if you use a shared DB role.
