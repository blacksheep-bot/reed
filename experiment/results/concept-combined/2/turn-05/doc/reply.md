# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a `business`. Tables: `businesses`, `practitioners`, `services`, `practitioner_services` (join), `practitioner_working_hours`, `practitioner_time_off`, `customers`, `appointments`, `payments`, `tags`, `customer_tags` (join).

## Extensions and types

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails/slugs

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',        -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id),
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  deposit_cents    integer NOT NULL DEFAULT 0,       -- deposit required to book
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (deposit_cents BETWEEN 0 AND price_cents)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);
```

## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Recurring weekly hours, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off absences (holidays, sick days)
CREATE TABLE practitioner_time_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  during      tstzrange NOT NULL,
  reason      text,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),

  UNIQUE (business_id, id),  -- target for tenant-safe FKs from payments

  -- tenant-safe foreign keys: all referenced rows must belong to the same business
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
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
CREATE INDEX practitioner_time_off_idx              ON practitioner_time_off USING gist (practitioner_id, during);
```

## Payments (deposits and refunds)

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               payment_kind NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  refunds_payment_id uuid,                                       -- set only on refunds
  provider           text NOT NULL,                              -- e.g. 'stripe'
  provider_ref       text,                                       -- charge / refund id at the provider
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, appointment_id)     REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_ref)                                -- idempotent webhooks
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refunds_idx     ON payments (refunds_payment_id);

-- A refund must target a succeeded deposit on the same appointment and
-- may not push total refunds (pending + succeeded) above the deposit.
CREATE FUNCTION check_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dep payments%ROWTYPE; refunded integer;
BEGIN
  IF NEW.kind <> 'refund' THEN RETURN NEW; END IF;
  SELECT * INTO dep FROM payments WHERE id = NEW.refunds_payment_id FOR UPDATE;
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded'
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must target a succeeded deposit on the same appointment';
  END IF;
  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE refunds_payment_id = dep.id AND status <> 'failed' AND id <> NEW.id;
  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds deposit';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund();
```

## Customer tags

```sql
-- Tags are defined per business, then attached to customers
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         citext NOT NULL CHECK (length(btrim(name)) > 0),  -- 'VIP', 'vip' are the same tag
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),          -- optional UI colour
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

-- Many-to-many: a customer can have many tags, a tag many customers
CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  -- tenant-safe: customer and tag must belong to the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X" (the PK already covers "tags for customer Y")
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Example queries:

```sql
-- tag a customer (idempotent)
INSERT INTO customer_tags (business_id, customer_id, tag_id)
VALUES ($1, $2, $3) ON CONFLICT DO NOTHING;

-- customers having ALL of a set of tags
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name = ANY ($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);
```

## Rationale

- **Tenancy**: every table carries `business_id` (`businesses` itself is the tenant root). Each parent has a `(business_id, id)` unique key and every child uses a composite FK to it, so no row can reference another business's practitioner, service, customer, tag, appointment or payment (including a refund pointing at its deposit). Queries should always filter on `business_id`.
- **No double-booking in the database**: the `EXCLUDE ... gist` constraint on `(practitioner_id, tstzrange)` makes overlaps impossible even under concurrent inserts. Cancelled, completed and no-show rows are excluded so slots free up.
- **Time**: all instants are `timestamptz` (UTC). Recurring working hours are plain `time` plus weekday, interpreted in `businesses.timezone`, which keeps DST correct.
- **Price snapshot**: `appointments.price_cents` copies the service price so later price edits don't rewrite history. `ends_at` is stored (start + duration) for the same reason, and it is what the exclusion constraint uses.
- **Money** is integer cents plus a currency code, never floats.
- **UUID keys** avoid exposing sequential IDs in public booking URLs.
- **Customers per business**: the same person booking at two businesses is two rows. This keeps data isolated. Add a global `users` table later if you need logins.
- **Deletes**: soft-delete (`deleted_at` / `is_active`) for businesses, practitioners and services, because appointments reference them. No `ON DELETE CASCADE` on appointments.
- **Payments** are an append-only ledger: a deposit is a `payments` row, a refund is another row pointing at the deposit. Nothing is updated or deleted, so the history is auditable. Balance = sum of succeeded deposits minus succeeded refunds.
- **Refund limit** is enforced by a trigger that locks the deposit row, so concurrent refunds can't exceed it.
- **Tags** are per business (unique case-insensitive name) and linked to customers through `customer_tags`. The composite FKs stop a customer from getting another business's tag, and deleting a customer or tag removes only the links.
- **Not included**: reminders, recurring appointments, practitioner logins. Add them as separate tables referencing `appointments`.
