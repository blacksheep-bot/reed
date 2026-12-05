# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for practitioners, services, customers and appointments. Requires Postgres 13+ with the `citext` and `btree_gist` extensions.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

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
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE practitioners (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  role        text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)                   -- NULLs allowed multiple times
);
```

## Customer tags

Tags are per business and many-to-many with customers. Names are case-insensitive and unique within a business.

```sql
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext NOT NULL CHECK (length(btrim(name)) > 0),
  color       text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  tag_id      uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  -- composite FKs keep a customer and tag in the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers (business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags (business_id, id)      ON DELETE CASCADE
);

CREATE INDEX customer_tags_tag_idx ON customer_tags (business_id, tag_id);
```

Find customers with a tag: `SELECT c.* FROM customers c JOIN customer_tags ct ON ct.customer_id = c.id JOIN tags t ON t.id = ct.tag_id WHERE t.business_id = $1 AND t.name = 'vip';`

## Supporting tables (who does what, and when)

```sql
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                    -- local to businesses.timezone
  end_time    time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id      uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                     -- target for payments FK
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
```

## Payments (deposits and refunds)

One ledger table: every money movement is a row. A deposit is a `payment`, a refund is a `refund` that points at the payment it reverses. Rows are never updated to change amounts, so the history stays auditable.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

-- Deposit policy per service (0 = no deposit required)
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
    CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               payment_kind   NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer  NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)  NOT NULL,
  refund_of          uuid,                       -- set only when kind = 'refund'
  provider           text NOT NULL,              -- e.g. 'stripe'
  provider_ref       text,                       -- charge / refund id at the provider
  idempotency_key    text NOT NULL,              -- protects against double-submits and webhook retries
  failure_reason     text,
  reason             text,                       -- why refunded, free text
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, refund_of)      REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- Block refunding more than was paid (counts pending refunds too, so concurrent requests can't over-refund)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig payments%ROWTYPE;
  refunded bigint;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  -- lock the original payment row to serialize concurrent refunds
  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' THEN
    RAISE EXCEPTION 'can only refund a succeeded payment';
  END IF;
  IF orig.currency <> NEW.currency OR orig.appointment_id <> NEW.appointment_id THEN
    RAISE EXCEPTION 'refund must match payment currency and appointment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds original payment';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net paid per appointment (succeeded rows only)
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.business_id = a.business_id AND p.appointment_id = a.id AND p.status = 'succeeded'
GROUP BY a.business_id, a.id, a.price_cents;
```

Typical flow:

1. **Deposit:** on booking, insert `kind='deposit'`, `status='pending'`, `amount_cents = services.deposit_cents`, with a fresh `idempotency_key`. Create the charge at the provider, then set `status='succeeded'` from the provider webhook and confirm the appointment.
2. **Refund:** insert `kind='refund'`, `refund_of = <deposit id>`, `status='pending'`. Call the provider's refund API, then mark it `succeeded` or `failed` from the webhook. Partial refunds work by inserting several refund rows, and the trigger caps their total.
3. **Cancellation policy** (full, partial or no deposit refund depending on notice) lives in application code. The schema only enforces that refunds never exceed what was paid.

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including join tables and `practitioner_working_hours`. The `appointment_balances` view exposes it too, so always filter by it. and composite FKs `(business_id, x_id)` make it impossible for an appointment to reference another tenant's practitioner, service or customer. It also gives a simple hook for row-level security.
- **UUID primary keys.** Safe to expose in URLs and APIs, with no enumeration. Swap to `bigint identity` if you prefer smaller indexes.
- **`timestamptz` for all instants, IANA timezone per business.** Store UTC, convert for display. Working hours are local `time` values, resolved against `businesses.timezone` so DST is handled correctly.
- **Overlap prevention in the database.** The `EXCLUDE` constraint with `tstzrange` stops double-booking even under concurrent requests. It ignores cancelled, completed and no-show rows, so those slots free up. If service buffers should block time, include them in `ends_at` or in the range expression.
- **Price and currency snapshot on the appointment.** Later changes to a service's price don't rewrite history. Money is integer minor units, not floats.
- **Duration is not duplicated beyond `starts_at`/`ends_at`.** `services.duration_minutes` is the default used to compute `ends_at` at booking time, and the appointment keeps its own end time.
- **`practitioner_services` join table** limits which practitioners can perform which services.
- **Customers are scoped per business**, so the same person at two businesses is two rows. This avoids cross-tenant data sharing. Add a global `users` table later if customers need a login across businesses.
- **Soft delete only where it matters** (`businesses.deleted_at`). Practitioners and services use `is_active` so historical appointments keep valid references. Appointment FKs have no cascade, which blocks deleting practitioners, services or customers who have history.
- **Payments as an append-only ledger.** Deposits and refunds are rows in `payments`, never edited amounts. A trigger stops over-refunding, and idempotency keys plus unique provider refs make webhook retries safe.
- **Not included (add as needed):** reminders and notifications, recurring appointments, practitioner time off or blocked slots, multiple locations, and audit logs.
