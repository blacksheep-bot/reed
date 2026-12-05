# Bookings app: Postgres schema

Multi-tenant schema: every table is scoped to a `business` via `business_id`, and composite foreign keys keep references inside one business. Practitioners perform services, customers book appointments with a practitioner for a service. Requires `btree_gist` (for the double-booking constraint) and `citext` (for case-insensitive emails and slugs).

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                  -- target for composite FKs
  UNIQUE (business_id, email)
);

CREATE TABLE practitioners_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  starts_at time NOT NULL,                   -- local to business timezone
  ends_at   time NOT NULL,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioners_working_hours (business_id, practitioner_id, weekday);
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioners_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);
```

## Customer tags

Each business defines its own tags (for example `VIP`, `new`, `allergy`), and any number of them can be attached to a customer. A join table links the two, and composite FKs keep both sides in the same business.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL,               -- case-insensitive: 'VIP' = 'vip'
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X"
CREATE INDEX ON customer_tags (tag_id, customer_id);
```

Usage:

- **Tag a customer:** `INSERT INTO customer_tags (business_id, customer_id, tag_id) VALUES (...) ON CONFLICT DO NOTHING;`
- **Filter by tag:** join `customer_tags` on `tag_id`. For customers having all of several tags, group by `customer_id` and use `HAVING count(*) = <n>`.
- **Delete a tag:** cascades and removes it from every customer.

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id     uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no overlapping active appointments for the same practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
```

## Payments (deposits and refunds)

An appointment can require a deposit (set per service, snapshotted on the appointment). Money movement is an append-only ledger: each deposit and each refund is its own row in `payments`, and a refund points at the deposit it reverses. Balances are derived, never stored.

```sql
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  ADD CONSTRAINT services_deposit_le_price CHECK (deposit_cents <= price_cents);

ALTER TABLE appointments
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot at booking time
  ADD CONSTRAINT appointments_deposit_le_price CHECK (deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),   -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  refunds_payment_id uuid,                                        -- set only on refunds
  provider           text NOT NULL DEFAULT 'stripe',
  provider_ref       text,                                        -- e.g. charge / refund id
  idempotency_key    text NOT NULL,
  reason             text,
  failure_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (business_id, id),
  UNIQUE (business_id, provider, provider_ref),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL))
);

-- appointments needs a (business_id, id) key for the composite FK above
ALTER TABLE appointments ADD UNIQUE (business_id, id);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL;

-- Net amount held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id, a.id AS appointment_id,
       COALESCE(SUM(CASE WHEN p.kind = 'deposit' THEN p.amount_cents ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.status = 'succeeded'
GROUP BY a.business_id, a.id;
```

How it works:

- **Take a deposit:** insert a `deposit` row as `pending` with a client-generated `idempotency_key`, call the provider, then mark it `succeeded` or `failed` (usually from the provider webhook). Confirm the appointment once the deposit succeeds.
- **Refund:** insert a `refund` row referencing the deposit via `refunds_payment_id`. The app must check, inside one transaction that locks the deposit row (`SELECT ... FOR UPDATE`), that succeeded plus pending refunds don't exceed the deposit amount. That rule spans rows, so a plain constraint can't enforce it. Partial refunds work, and so do several refunds against one deposit.
- **Refund policy** (for example, full refund if cancelled 24 hours or more ahead) is application logic. The schema only records what happened, and `reason` can say why.
- **Safe retries:** `idempotency_key` stops a retried request from charging or refunding twice. `provider_ref` is unique per business so a replayed webhook can't create a duplicate.

## Rationale

- **Tenant isolation by construction.** Every table carries `business_id` (including `practitioners_working_hours`, and `payments` refunds now point at their deposit via a composite FK), and composite FKs `(business_id, x_id)` make it impossible to link, say, a customer from one business to a practitioner from another. It also makes row-level security simple.
- **No double booking at the database level.** The `EXCLUDE USING gist` constraint rejects overlapping `pending`/`confirmed` appointments for a practitioner, even under concurrent requests. Cancelled and completed rows are excluded, so slots free up on cancellation.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled in the app when generating slots.
- **Price and currency are snapshotted** on the appointment, so later service price changes don't rewrite history.
- **Soft deactivation** (`active`) on practitioners and services instead of deletes, since appointments reference them (no cascade there on purpose).
- **Customers are per-business**, not global accounts. A person visiting two businesses is two rows, which avoids cross-tenant data sharing. Add a `users` table later if customers need logins.
- **UUID keys** are safe to expose in URLs. Swap to `bigint identity` if you prefer smaller indexes.
- **Not included (add as needed):** time-off/blackout dates, multiple locations, recurring appointments, reminders/notifications, an `updated_at` trigger.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows with positive amounts, and balances are derived. This keeps an audit trail and makes partial and multiple refunds natural. The cap on total refunds per deposit is enforced in application code under a row lock.
- **Tags are per business and many-to-many.** A `tags` table plus a `customer_tags` join table, with composite FKs so a customer can't get another business's tag. Names are `citext` and unique per business, so `VIP` and `vip` can't both exist.
