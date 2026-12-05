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
