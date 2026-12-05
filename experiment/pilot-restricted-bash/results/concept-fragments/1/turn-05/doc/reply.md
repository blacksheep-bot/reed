# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every table other than `businesses` itself (practitioners, practitioner_working_hours, services, practitioner_services, customers, tags, customer_tags, appointments, payments) carries a non-null `business_id`, and every cross-table reference is a composite `(business_id, id)` foreign key, so tenant isolation is enforced by constraints.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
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
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                      -- target for composite FKs
  UNIQUE (business_id, email)
);

CREATE TABLE practitioner_working_hours (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,                 -- local to businesses.timezone
  end_time        time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3) NOT NULL DEFAULT 'USD',
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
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
  UNIQUE (business_id, email)
);
```

## Customer tags

Tags are defined per business and attached to customers through a join table.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 50),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)          -- "VIP" and "vip" are the same tag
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

CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Find customers with all of several tags:

```sql
SELECT c.* FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name = ANY($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);   -- drop HAVING for "any of"
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                      -- target for payments FK

  -- same-tenant guarantees
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx ON appointments (practitioner_id, starts_at);
```

## Payments (deposits and refunds)

One row per money movement. A deposit is a `deposit` row; a refund is a `refund` row pointing at the deposit it reverses. Partial and multiple refunds are allowed, and a trigger stops total refunds from exceeding the deposit.

```sql
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  parent_payment_id  uuid,                        -- refund -> the deposit being refunded
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text NOT NULL,               -- e.g. 'stripe'
  provider_ref       text,                        -- charge / refund id at the provider
  idempotency_key    text NOT NULL,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (parent_payment_id IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id)    REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, parent_payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_parent_idx      ON payments (parent_payment_id);

-- Refunds must reference a succeeded deposit on the same appointment and currency,
-- and total non-failed refunds must not exceed the deposit.
CREATE FUNCTION payments_check_refund() RETURNS trigger AS $$
DECLARE
  dep      payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  SELECT * INTO dep FROM payments WHERE id = NEW.parent_payment_id FOR UPDATE;  -- serialises concurrent refunds
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded'
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must reference a succeeded deposit on the same appointment and currency';
  END IF;

  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE parent_payment_id = NEW.parent_payment_id
     AND status <> 'failed' AND id <> NEW.id;

  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed deposit (%)', refunded + NEW.amount_cents, dep.amount_cents;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER payments_refund_guard
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_check_refund();
```

Net amount held for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded'
GROUP BY appointment_id;
```

## Rationale

- **Double-booking is prevented by the database.** The `EXCLUDE ... gist` constraint rejects overlapping `pending`/`confirmed` appointments for one practitioner, so races between concurrent requests can't slip through. Cancelled and no-show rows drop out of the constraint and keep history.
- **Every table is scoped to a business.** This includes the join tables `practitioner_working_hours`, `practitioner_services` and `customer_tags`. Each has its own `business_id`, so row-level security and per-tenant exports or deletes need no joins.
- **Tenant integrity via composite FKs.** `(business_id, x_id)` references stop an appointment from pointing at a practitioner, service or customer from a different business. It also makes row-level security simple (`business_id = current_setting(...)`).
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. `businesses.timezone` is used to interpret `practitioner_working_hours` and to render times.
- **`ends_at` is stored, not derived.** If a service's duration changes later, existing appointments keep their original length. `price_cents`/`currency` are snapshotted for the same reason.
- **Customers are per business.** The same person at two businesses is two rows. That avoids cross-tenant data sharing. Add a global `users` table later if you want customer logins across businesses.
- **Tags are per business and many-to-many.** Composite FKs on `customer_tags` stop a customer from getting another business's tag. Names are unique per business and case-insensitive. Deleting a tag removes only its links, and deleting a customer removes their links.
- **`practitioner_services` join table** models who can perform what, which is needed for availability queries.
- **Money as integer cents** plus a currency code, so there are no float rounding issues.
- **Text + CHECK instead of enums.** It is easier to change statuses in a migration. `citext` makes emails case-insensitive.
- **Soft state, not soft deletes.** `is_active` and `status` retire practitioners, services and appointments without breaking history. FKs from `appointments` have no cascade, so records with bookings can't be deleted by accident.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows, never edits to a balance, so history is auditable. Amounts are positive and `kind` gives direction. Refunds link to their deposit and a locking trigger prevents over-refunding under concurrency. `idempotency_key` and `UNIQUE (provider, provider_ref)` make retries and duplicate webhooks safe. Deposit amounts are snapshotted on the appointment like price.
- **Not included, on purpose:** time off or holidays, recurring appointments, balance payments beyond the deposit, payouts, reminders. Card data is never stored; keep only the provider's reference ids. Each fits as a new table keyed on `practitioner_id` or `appointment_id`.
