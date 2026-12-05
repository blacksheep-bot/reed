# Bookings app: Postgres schema

Multi-tenant: every row belongs to a business. Requires `CREATE EXTENSION IF NOT EXISTS btree_gist; CREATE EXTENSION IF NOT EXISTS citext;`

```sql
CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)                   -- NULLs allowed multiple times
);
```

## Customer tags

```sql
-- Tag vocabulary, defined per business (e.g. 'VIP', 'allergy', 'new')
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) > 0),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),   -- optional UI hint
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),                   -- case-insensitive via citext
  UNIQUE (business_id, id)                      -- target for composite FK
);

-- Many-to-many: a customer can have many tags, a tag many customers
CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (business_id, tag_id);         -- "all customers with tag X"
```

## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,
  end_time        time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TABLE appointments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  customer_id     uuid NOT NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          appointment_status NOT NULL DEFAULT 'pending',
  price_cents     integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency        char(3) NOT NULL,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz,
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                     -- target for payments FK
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Payments (deposits and refunds)

```sql
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');
CREATE TYPE refund_status  AS ENUM ('pending', 'succeeded', 'failed');

-- Money in: a deposit (or any payment) against an appointment
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid NOT NULL,
  appointment_id      uuid NOT NULL,
  amount_cents        integer NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL,
  status              payment_status NOT NULL DEFAULT 'pending',
  provider            text NOT NULL,             -- e.g. 'stripe'
  provider_payment_id text,                      -- processor's charge/intent id
  idempotency_key     text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id)
    REFERENCES appointments(business_id, id)
);

-- Money out: partial or full refund of one payment
CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  payment_id         uuid NOT NULL,
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  status             refund_status NOT NULL DEFAULT 'pending',
  reason             text,
  provider_refund_id text UNIQUE,
  idempotency_key    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  refunded_at        timestamptz,
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id)
    REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON refunds (business_id, payment_id);

-- Guard: refunds can never exceed what was paid
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  SELECT amount_cents INTO paid FROM payments
    WHERE business_id = NEW.business_id AND id = NEW.payment_id
    FOR UPDATE;                                -- serialises concurrent refunds
  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded FROM refunds
    WHERE business_id = NEW.business_id AND payment_id = NEW.payment_id
      AND status <> 'failed' AND id <> NEW.id;
  IF NEW.status <> 'failed' AND refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment amount';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_check BEFORE INSERT OR UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net amount held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       COALESCE(p.paid, 0)     AS paid_cents,
       COALESCE(r.refunded, 0) AS refunded_cents,
       COALESCE(p.paid, 0) - COALESCE(r.refunded, 0) AS net_cents
FROM appointments a
LEFT JOIN (SELECT business_id, appointment_id, SUM(amount_cents) AS paid
           FROM payments WHERE status = 'succeeded'
           GROUP BY 1, 2) p
       ON p.business_id = a.business_id AND p.appointment_id = a.id
LEFT JOIN (SELECT pay.business_id, pay.appointment_id, SUM(rf.amount_cents) AS refunded
           FROM refunds rf
           JOIN payments pay ON pay.business_id = rf.business_id AND pay.id = rf.payment_id
           WHERE rf.status = 'succeeded'
           GROUP BY 1, 2) r
       ON r.business_id = a.business_id AND r.appointment_id = a.id;
```

## Rationale

- **Tenant isolation in the schema.** `businesses` is the tenant root. Every other table carries a `NOT NULL business_id`, including the join tables (`practitioner_services`, `customer_tags`) and `practitioner_working_hours`. The `appointment_balances` view exposes it too. Composite FKs `(business_id, id)` make it impossible to link rows across businesses: you can't book another business's practitioner, service or customer, or pay against another business's appointment. The refund trigger and view joins are scoped by `business_id`, and indexes lead with it so tenant-filtered queries stay fast.
- **No double-booking by constraint.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for one practitioner at the database level. This avoids races that app-level checks miss. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are wall-clock times interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price snapshot on appointments.** Editing a service's price later doesn't rewrite history. `ends_at` is stored (start plus duration) for the same reason: changing a service's duration doesn't move past bookings.
- **`practitioner_services` join table.** Many-to-many: not every practitioner does every service.
- **Customers scoped per business.** The same person can be a customer of several businesses without cross-tenant data sharing. Email is `citext`, so uniqueness is case-insensitive.
- **UUID primary keys** are safe to expose in URLs. Small internal tables (working hours) use identity bigints.
- **Soft state, not deletes.** `is_active` on practitioners and services, and `status` on appointments, keep history intact. Cascades only apply when a whole business is removed.
- **Payments are an append-only ledger.** Deposits live in `payments`, refunds in `refunds` (many per payment, so partial refunds work). Balances are derived, never stored. A row-locking trigger stops concurrent refunds from exceeding the amount paid. Unique idempotency keys and processor ids make webhook retries safe. Amounts are integer cents.
- **Cancelling doesn't auto-refund.** Refund policy (e.g. deposit forfeited for late cancellations) belongs in app code: it inserts a `refunds` row, and the processor webhook flips it to `succeeded`.
- **Tags are a per-business vocabulary plus a join table.** Tags are rows, not a text array, so they can be renamed, coloured and listed in one place. Composite FKs keep a customer from carrying another business's tag. Names are `citext`, so "VIP" and "vip" can't both exist. Deleting a tag or customer cleans up its links.
- **Not included (add as needed):** tagging other entities (appointments, services), tag-based permissions, time-off or exceptions table, practitioner login/users, required-deposit amounts on services, payouts/fees/disputes, reminders/notifications, multiple locations, and Row Level Security policies keyed on `business_id`.
