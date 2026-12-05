# Bookings app: Postgres schema

Multi-tenant: every row hangs off `businesses`. Requires `CREATE EXTENSION btree_gist;` (for the double-booking constraint) and `citext` (for emails).

## Businesses and staff

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| name | text | not null |
| slug | citext | unique, used in public URLs |
| timezone | text | not null, IANA name, e.g. `Europe/London` |
| email | citext | |
| phone | text | |
| created_at | timestamptz | default `now()` |

**staff**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| active | boolean | default true |
| created_at | timestamptz | default `now()` |

**staff_working_hours** (weekly availability)

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| staff_id | bigint | FK → staff, on delete cascade |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |

## Services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | default 0, check >= 0 |
| price_cents | integer | check >= 0 |
| currency | char(3) | default business currency, ISO 4217 |
| active | boolean | default true |

**staff_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| staff_id | bigint | FK → staff |
| service_id | bigint | FK → services |
| | | PK (staff_id, service_id) |

**customers**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business (partial, where not null) |
| phone | text | |
| notes | text | |
| created_at | timestamptz | default `now()` |

## Customer tags

Tags are defined per business, then attached to customers through a join table.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | citext | not null, unique per business |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz | default `now()` |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | bigint | FK → customers, on delete cascade |
| tag_id | bigint | FK → tags, on delete cascade |
| created_at | timestamptz | default `now()` |
| created_by_staff_id | bigint | FK → staff, nullable |
| | | PK (customer_id, tag_id) |

```sql
CREATE TABLE tags (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint NOT NULL REFERENCES businesses(id),
  name        citext NOT NULL,
  color       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),
  UNIQUE (business_id, id)
);

CREATE TABLE customer_tags (
  customer_id         bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tag_id              bigint NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by_staff_id bigint REFERENCES staff(id),
  PRIMARY KEY (customer_id, tag_id)
);

-- find all customers with a given tag
CREATE INDEX ON customer_tags (tag_id, customer_id);
```

Find customers who have both `vip` and `allergy`:

```sql
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name IN ('vip', 'allergy')
GROUP BY c.id
HAVING count(*) = 2;
```

A customer and a tag must belong to the same business. Enforce it with a trigger on `customer_tags`, or add `business_id` to `customer_tags` with composite FKs to `(business_id, id)` on both `customers` and `tags`. The second option needs a `UNIQUE (business_id, id)` on `customers`.

## Appointments

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| staff_id | bigint | FK → staff, not null |
| service_id | bigint | FK → services, not null |
| customer_id | bigint | FK → customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | price snapshot at booking time |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at | timestamptz | default `now()` |

Constraints and indexes:

```sql
-- no overlapping active bookings for one staff member
ALTER TABLE appointments ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status = 'booked');

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
```

## Payments (deposits and refunds)

Add a deposit amount to the catalog and snapshot it on the appointment:

```sql
ALTER TABLE services     ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0);
ALTER TABLE appointments ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0);
```

**payments** (append-only ledger: a deposit is one row, each refund is another row)

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| appointment_id | bigint | FK → appointments, not null, on delete restrict |
| customer_id | bigint | FK → customers, not null |
| kind | text | check in (`deposit`,`refund`) |
| amount_cents | integer | check > 0, always positive; `kind` gives the direction |
| currency | char(3) | not null, ISO 4217 |
| status | text | check in (`pending`,`succeeded`,`failed`), default `pending` |
| provider | text | e.g. `stripe` |
| provider_ref | text | gateway charge or refund id, unique with `provider` |
| refund_of_id | bigint | FK → payments (self); required for refunds, null for deposits |
| reason | text | refund reason |
| created_at | timestamptz | default `now()` |

Constraints and indexes:

```sql
ALTER TABLE payments ADD CONSTRAINT refund_links_deposit CHECK (
  (kind = 'refund' AND refund_of_id IS NOT NULL) OR
  (kind = 'deposit' AND refund_of_id IS NULL)
);
CREATE UNIQUE INDEX ON payments (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;
```

Rules to enforce in a trigger or in the transaction that inserts a refund:

- The refunded deposit must be `succeeded`, and the refund must belong to the same appointment.
- The sum of non-failed refunds for a deposit must not exceed that deposit's `amount_cents`. Lock the deposit row (`SELECT ... FOR UPDATE`) first so concurrent refunds can't over-refund.

Net paid for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded'
GROUP BY appointment_id;
```

## Rationale

- **Tenant scoping:** `business_id` on every table keeps queries and row-level security simple. To stop cross-tenant references, make child FKs composite, e.g. `(business_id, staff_id)` against a unique `(business_id, id)` on staff.
- **Double-booking is enforced by the database:** the exclusion constraint on `tstzrange` is race-free, unlike an app-level check. It applies only to `booked` rows, so cancelled slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC and rendered in the business's zone. Working hours are local `time` values, so they stay correct across DST.
- **Price and duration snapshot:** `ends_at` and `price_cents` are stored on the appointment, so later edits to a service don't rewrite history.
- **`staff_services` join table:** models many-to-many skills without duplicating services per person.
- **Customers per business:** the same person at two businesses is two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need one login.
- **Soft state over deletes:** `active` flags and `status` preserve appointment history; use `on delete restrict` on appointment FKs.
- **Payments are a ledger:** deposits and refunds are separate rows linked by `refund_of_id`, so history is never edited and partial or multiple refunds work. Amounts are positive and `kind` sets the sign. The gateway reference is unique, which makes webhook retries idempotent.
- **Not covered yet:** time off or holidays (add `staff_time_off`), recurring appointments, balance payments beyond the deposit, payouts, and multi-location businesses.
