# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, practitioners, services, customers and appointments. Two small join tables (`practitioner_services`, `practitioner_hours`) are added because appointments need them to be useful, a `payments` ledger covers deposits and refunds, and `tags` let each business label its customers.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                          -- target for composite FKs
  UNIQUE (business_id, email)
);
```

## services, customers and join tables

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- 0 = no deposit required
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (deposit_cents <= price_cents)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text        NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- weekly recurring availability, in the business's local time
CREATE TABLE practitioner_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid     NOT NULL,
  practitioner_id    uuid     NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_hours_practitioner_idx ON practitioner_hours (business_id, practitioner_id, weekday);
```

## customer tags

Each business defines its own tags (for example "VIP" or "allergy: latex") and attaches any number of them to a customer.

```sql
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext      NOT NULL,          -- case-insensitive: 'VIP' = 'vip'
  color       text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),  -- optional UI hint
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                  -- target for composite FK
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id uuid        NOT NULL,
  customer_id uuid        NOT NULL,
  tag_id      uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X"
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Usage: insert into `tags` once per label, then tag a customer with `INSERT INTO customer_tags (business_id, customer_id, tag_id) ...`. Deleting a tag removes it from every customer. Re-tagging is idempotent with `ON CONFLICT DO NOTHING`.

## appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL,
  practitioner_id     uuid        NOT NULL,
  service_id   uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer    NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),

  UNIQUE (business_id, id),   -- target for payments' composite FK

  -- every reference must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_service_idx        ON appointments (service_id);
```

## payments (deposits and refunds)

A service can require a deposit (`services.deposit_cents`), copied onto the appointment at booking time like the price. Each money movement is one row in `payments`.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'charge', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid           NOT NULL,
  appointment_id uuid           NOT NULL,
  kind           payment_kind   NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind sets direction
  currency       char(3)        NOT NULL,
  refund_of      uuid,          -- set only on refunds: the payment being reversed
  reason         text,
  provider       text,          -- e.g. 'stripe'
  provider_ref   text,          -- provider's charge/refund id
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  -- a refund must belong to the same appointment as the payment it reverses
  FOREIGN KEY (appointment_id, refund_of)   REFERENCES payments(appointment_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- refunds can't exceed the original payment (a CHECK can't see other rows)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig     payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;  -- serialises concurrent refunds

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' THEN
    RAISE EXCEPTION 'can only refund a succeeded deposit or charge';
  END IF;
  IF orig.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund currency must match the original payment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed original payment (%)',
      refunded + NEW.amount_cents, orig.amount_cents;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- net money held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
GROUP BY a.business_id, a.id;
```

Typical flow: create a `deposit` row as `pending`, flip it to `succeeded` from the provider webhook, and on cancellation insert a `refund` row with `refund_of` set to the deposit. Whether a cancellation refunds the deposit (for example, only if cancelled more than 24 hours ahead) is a business rule for app code, not the schema.

## Rationale

- **Tenancy via `business_id` on every table.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including the join tables (`practitioner_services`, `practitioner_hours`, `customer_tags`) and the `appointment_balances` view. Composite FKs `(business_id, x_id)` make it impossible for a row to link to a practitioner, service, customer, tag or appointment from a different business. `payments.refund_of` is covered transitively: it must share an `appointment_id`, and that appointment is already tied to one business. Always filter by `business_id` in queries. The schema guarantees consistency, not read isolation; for that, add row-level security keyed on `business_id`.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(practitioner_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `practitioner_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **Soft deactivation (`is_active`) over deletes** for practitioners and services, so historical appointments keep their references. Appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Payments are an append-only ledger.** Deposits, balance charges and refunds are separate rows in `payments`. A refund is a row pointing at the payment it reverses, so history is never edited and partial or multiple refunds work. Amounts are always positive; `kind` gives the direction.
- **Refund limits live in a trigger.** A CHECK can't see other rows, so `check_refund_total` locks the original payment and rejects refunds that exceed it, are in another currency, or target a payment that didn't succeed.
- **Provider IDs are unique.** `UNIQUE (provider, provider_ref)` makes webhook retries idempotent: insert, and on conflict update the status.
- **Tags are per business and many-to-many.** `tags` is unique on `(business_id, name)` with a `citext` name, so "VIP" and "vip" can't both exist. `customer_tags` uses composite FKs, so a customer can't get another business's tag. Tags are free-form labels with no built-in meaning; the schema doesn't enforce any behaviour from them. Tagging only customers is an assumption; the same join pattern works for appointments if you need it.
- **Left out for now:** time off and holidays (add a `practitioner_time_off` table with a `tstzrange`), customer login/auth, tax and tips, payouts to businesses, and recurring appointments. Use a trigger or app code for `updated_at`.
