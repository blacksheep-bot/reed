# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name
  email       citext,
  phone       text,
  currency    char(3)     NOT NULL DEFAULT 'USD',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- staff
CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff',  -- owner/manager/staff
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- staff weekly availability (local time in business timezone)
CREATE TABLE staff_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time)
);

-- time off / blocked time
CREATE TABLE staff_time_off (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id  bigint      NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period    tstzrange   NOT NULL,
  reason    text
);

-- services
CREATE TABLE services (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  description   text,
  duration_min  integer     NOT NULL CHECK (duration_min > 0),
  buffer_min    integer     NOT NULL DEFAULT 0 CHECK (buffer_min >= 0),
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),
  deposit_cents integer     NOT NULL DEFAULT 0,       -- 0 = no deposit required
  active        boolean     NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  staff_id           bigint  NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  service_id         bigint  NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  price_cents_override integer CHECK (price_cents_override >= 0),
  PRIMARY KEY (staff_id, service_id)
);

-- customers (scoped per business)
CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- tags (defined per business, applied to customers)
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL,
  color        text,                                   -- optional UI hint, e.g. '#22aa66'
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),
  UNIQUE (business_id, id)
);

CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  -- composite FKs: a customer can only get tags from its own business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (tag_id);  -- "all customers with tag X"

-- appointments
CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  staff_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot
  deposit_cents integer    NOT NULL DEFAULT 0,                 -- snapshot
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- composite FKs keep every reference inside the same business
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a staff member
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

-- payments: one row per money movement (deposit charge or refund)
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint         NOT NULL,
  appointment_id  bigint         NOT NULL REFERENCES appointments(id),
  kind            payment_kind   NOT NULL,
  status          payment_status NOT NULL DEFAULT 'pending',
  amount_cents    integer        NOT NULL CHECK (amount_cents > 0),  -- always positive
  currency        char(3)        NOT NULL,
  provider        text           NOT NULL DEFAULT 'stripe',
  provider_ref    text,                       -- e.g. PaymentIntent / Refund id
  refund_of       bigint REFERENCES payments(id),  -- the deposit being refunded
  reason          text,
  idempotency_key text           NOT NULL UNIQUE,  -- safe retries, no double charge
  created_at      timestamptz    NOT NULL DEFAULT now(),
  updated_at      timestamptz    NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id) REFERENCES businesses(id),
  UNIQUE (provider, provider_ref),
  -- refunds must point at a deposit; deposits must not
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- net paid per appointment = succeeded deposits - succeeded refunds
CREATE VIEW appointment_balances AS
SELECT a.id AS appointment_id,
       a.deposit_cents AS deposit_due_cents,
       COALESCE(SUM(CASE p.kind WHEN 'deposit' THEN p.amount_cents
                                WHEN 'refund'  THEN -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id
GROUP BY a.id;

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON staff_time_off USING gist (staff_id, period);
CREATE INDEX ON staff (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id);
```

## Rationale

- **Multi-tenant by `business_id`.** Every tenant-owned table carries it (directly or via a parent), so queries and row-level security are simple.
- **Composite FKs on `appointments`.** `UNIQUE (business_id, id)` on parents plus composite FKs make it impossible to book a staff member, service or customer from a different business.
- **Double-booking prevented in the database.** A GiST exclusion constraint on `(staff_id, time range)` rejects overlaps under concurrency, which app-level checks can't guarantee. It applies only to active statuses, so cancelled slots are reusable.
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. Working hours are local `time` values interpreted in `businesses.timezone`, so DST is handled correctly.
- **Money as integer cents.** This avoids float errors. `appointments.price_cents` is a snapshot, so later price changes don't rewrite history.
- **`staff_services` join table.** This models who can do what, with an optional per-staff price override.
- **Customers per business.** A customer is a record in one business, which avoids cross-tenant data leaks. Add a global `users` table later if customers need a login across businesses.
- **Soft state, not deletes.** Appointments use `status` and `cancelled_at`. Staff and services use `active`, so history stays intact.
- **`citext` for emails and slugs.** Uniqueness is case-insensitive. Note that `UNIQUE (business_id, email)` allows multiple NULLs.
- **Identity bigint keys.** They are compact and fast. Switch to UUIDs if you expose IDs publicly.
- **Payments as an append-only ledger.** Each deposit and each refund is its own `payments` row with a positive amount. Net paid is derived (`appointment_balances`), so partial and multiple refunds work and nothing is overwritten.
- **Deposit snapshot.** `services.deposit_cents` is the default. `appointments.deposit_cents` copies it at booking time, so later price changes don't affect existing bookings.
- **Refunds link to their deposit** via `refund_of`, and a CHECK ties `kind` to it. Enforce "refunds ≤ deposit paid" in app code inside a transaction that locks the deposit row (`SELECT ... FOR UPDATE`). A plain CHECK can't see other rows.
- **Idempotency and provider ids.** `idempotency_key` is unique, so retries can't double-charge. `(provider, provider_ref)` is unique, so webhook replays are safe. Set `status` from provider webhooks, not just from the client response.
- **Refund policy lives in app code** (for example, full refund if cancelled 24h or more ahead). The schema only records what happened. Cancelling an appointment does not auto-refund.
- **No card data stored.** Only provider references, which keeps you out of PCI scope.
- **Tags are per business.** `tags` holds the business's tag vocabulary (unique, case-insensitive name). `customer_tags` is the many-to-many join. Composite FKs on `business_id` stop a customer from getting another business's tag. Deleting a tag or customer removes the links. Filter with `WHERE tag_id = ?`, or require all of several tags with `GROUP BY customer_id HAVING count(*) = n`.
- **Possible extensions.** Multi-location (`locations` table), recurring appointments, balance-due payments at the visit, tips, reminders, and multi-service appointments (an `appointment_items` table).
