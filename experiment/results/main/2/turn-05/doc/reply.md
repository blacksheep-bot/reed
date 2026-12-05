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
| slug | citext not null unique | public URL |
| timezone | text not null default 'UTC' | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| address | text | |
| currency | char(3) not null default 'USD' | ISO 4217 |
| created_at, updated_at | timestamptz not null default now() | |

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
| | unique (id, business_id) | target for composite FKs |

## practitioner_working_hours
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| practitioner_id | bigint not null | composite FK `(practitioner_id, business_id)` → practitioners(id, business_id) on delete cascade |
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
| deposit_cents | integer not null default 0 | check (deposit_cents between 0 and price_cents) |
| active | boolean not null default true | |
| created_at, updated_at | timestamptz | |
| | unique (id, business_id) | |

## practitioner_services (many-to-many)
| column | type | notes |
|---|---|---|
| business_id | bigint not null | |
| practitioner_id | bigint not null | composite FK `(practitioner_id, business_id)` → practitioners, on delete cascade |
| service_id | bigint not null | composite FK `(service_id, business_id)` → services, on delete cascade |
| price_cents_override | integer | optional per-practitioner price |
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
| | unique (id, business_id) | |

## tags
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null FK → businesses(id) on delete cascade | tags are per business |
| name | citext not null | e.g. `VIP`, `allergy`; unique `(business_id, name)` |
| color | text | optional UI hex, e.g. `#ff8800` |
| created_at | timestamptz not null default now() | |
| | unique (id, business_id) | target for composite FK |

## customer_tags (many-to-many)
| column | type | notes |
|---|---|---|
| customer_id | bigint not null | |
| tag_id | bigint not null | |
| business_id | bigint not null | |
| created_at | timestamptz not null default now() | |
| | PK (customer_id, tag_id) | |

```sql
FOREIGN KEY (customer_id, business_id) REFERENCES customers(id, business_id) ON DELETE CASCADE,
FOREIGN KEY (tag_id,      business_id) REFERENCES tags(id, business_id)      ON DELETE CASCADE
```
Index `(tag_id, customer_id)` for "all customers with tag X".

## appointments
| column | type | notes |
|---|---|---|
| id | bigint identity PK | |
| business_id | bigint not null | |
| practitioner_id | bigint not null | |
| service_id | bigint not null | |
| customer_id | bigint not null | |
| starts_at | timestamptz not null | |
| ends_at | timestamptz not null | check (ends_at > starts_at) |
| status | appointment_status not null default 'pending' | |
| price_cents | integer not null | snapshot of price at booking |
| deposit_cents | integer not null default 0 | snapshot of deposit due at booking |
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at, updated_at | timestamptz | |

Constraints:
```sql
FOREIGN KEY (practitioner_id,    business_id) REFERENCES practitioners(id, business_id),
FOREIGN KEY (service_id,  business_id) REFERENCES services(id, business_id),
FOREIGN KEY (customer_id, business_id) REFERENCES customers(id, business_id),
FOREIGN KEY (business_id) REFERENCES businesses(id),

-- no double-booking a practitioner
EXCLUDE USING gist (
  practitioner_id WITH =,
  tstzrange(starts_at, ends_at) WITH &&
) WHERE (status IN ('pending','confirmed'))
```

Indexes: `(business_id, starts_at)`, `(practitioner_id, starts_at)`, `(customer_id, starts_at desc)`.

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

Total refunds must not exceed the payment. Enforce in the same transaction that inserts the refund: lock the payment row (`SELECT ... FOR UPDATE`), then check `sum(amount_cents)` of non-failed refunds + new amount <= `payments.amount_cents`.

## Rationale
- **Tenant isolation:** every table except `businesses` itself (whose `id` is the tenant key) carries a `business_id not null` column directly, including join tables. Every cross-table FK is composite `(x_id, business_id)` → `x(id, business_id)`, so a row can't reference another tenant's data. Every tenant table has an index leading with `business_id`, and all uniqueness (email, tag name, idempotency key) is per business.
- **Row-level security:** enable on every tenant table with `USING (business_id = current_setting('app.business_id')::bigint)`. The app runs `SET LOCAL app.business_id = ...` per transaction. Use `FORCE ROW LEVEL SECURITY` if the app role owns the tables.
- **No double-booking in the database:** the exclusion constraint on `tstzrange` enforces it under concurrency, which app-level checks can't. Cancelled, completed and no-show rows are excluded, so slots free up on cancel.
- **`timestamptz` everywhere:** instants are stored in UTC. The business `timezone` is used to render times and to interpret `practitioner_working_hours`, which are local wall-clock times (this keeps DST correct).
- **Snapshot `price_cents` and `ends_at`:** later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived so the range constraint can use it.
- **Money as integer cents:** no float rounding. Currency lives on the business.
- **Tags:** a `tags` table plus `customer_tags` join, rather than a text array, so renaming or recoloring a tag is one row and tag lists can be managed per business. The composite FKs stop a customer being given another business's tag. Deleting a tag or customer removes only the links.
- **`practitioner_services`:** a join table, because not every practitioner performs every service. It also allows per-practitioner price overrides.
- **Customers per business:** simpler privacy and GDPR deletion. If you later want a cross-business identity, add a `users` table and a nullable `customers.user_id`.
- **Enums vs. text:** status is an enum for integrity. Practitioner role is text so it's cheap to extend. Switch it to an enum or a lookup table if it stabilises.
- **Soft deactivation (`active`)** on practitioners and services preserves appointment history, since appointment FKs are not cascading.
- **Payments:** separate `payments` and `refunds` tables, not a signed ledger, so each maps 1:1 to a provider object and supports partial refunds. Status comes from provider webhooks. Idempotency keys make retries safe. Amounts are never updated after creation. Net paid = succeeded payments − succeeded refunds. No card data is stored, only provider ids.
- **Not included (add when needed):** time off / holidays (`practitioner_time_off`), reminders, recurring appointments, auth/users, audit log. 
