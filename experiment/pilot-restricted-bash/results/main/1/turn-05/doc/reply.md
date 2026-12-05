# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TABLE businesses (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text        NOT NULL,
  slug         citext      NOT NULL UNIQUE,
  timezone     text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
  email        citext,
  phone        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',  -- 'owner' | 'manager' | 'practitioner'
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0,  -- deposit required to book
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- recurring weekly working hours (local time in the business timezone)
CREATE TABLE practitioner_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id bigint NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);

-- one-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id bigint   NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  reason       text,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_time_off (business_id, practitioner_id, starts_at);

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
  UNIQUE (business_id, email),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

-- TAGS: per-business labels that can be attached to customers
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL,                 -- e.g. 'VIP', 'allergy'
  color        text,                                 -- optional UI hint, e.g. '#ff8800'
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id, customer_id);  -- "all customers with tag X"

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id bigint    NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        appointment_status NOT NULL DEFAULT 'pending',
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer     NOT NULL DEFAULT 0,                 -- snapshot at booking time
  currency      char(3)     NOT NULL,
  customer_note text,
  cancelled_at  timestamptz,
  cancel_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON appointments (practitioner_id, starts_at);
CREATE INDEX ON practitioners (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;

-- PAYMENTS: deposits and refunds
CREATE TYPE payment_status AS ENUM
  ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded');
CREATE TYPE refund_status AS ENUM ('pending', 'succeeded', 'failed');

-- one row per deposit charge
CREATE TABLE payments (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint      NOT NULL,
  appointment_id    bigint      NOT NULL,
  amount_cents      integer     NOT NULL CHECK (amount_cents > 0),
  currency          char(3)     NOT NULL,
  status            payment_status NOT NULL DEFAULT 'pending',
  provider          text        NOT NULL DEFAULT 'stripe',
  provider_payment_id text      NOT NULL,       -- e.g. Stripe PaymentIntent id
  idempotency_key   text        NOT NULL,
  failure_reason    text,
  paid_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id)
);

-- one row per refund; many refunds allowed per payment (partial refunds)
CREATE TABLE refunds (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  payment_id         bigint      NOT NULL,
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  status             refund_status NOT NULL DEFAULT 'pending',
  reason             text,
  provider_refund_id text        UNIQUE,
  idempotency_key    text        NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON refunds (payment_id);

-- Guard: total non-failed refunds can never exceed the amount paid
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE
  paid  integer;
  total integer;
BEGIN
  SELECT amount_cents INTO paid FROM payments WHERE id = NEW.payment_id FOR UPDATE;
  SELECT COALESCE(SUM(amount_cents), 0) INTO total
    FROM refunds
   WHERE payment_id = NEW.payment_id
     AND status <> 'failed'
     AND id IS DISTINCT FROM NEW.id;
  IF NEW.status <> 'failed' AND total + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refunds (%) exceed payment amount (%)', total + NEW.amount_cents, paid;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_cap
  BEFORE INSERT OR UPDATE OF amount_cents, status ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();
```

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every table except `businesses` (the tenant itself) carries a non-null `business_id`, including the join and child tables (`practitioner_services`, `practitioner_working_hours`, `practitioner_time_off`, `customer_tags`, `refunds`). Composite unique keys `(business_id, id)` plus composite foreign keys make it impossible for an appointment to link a practitioner from one business to a customer from another. It also makes row-level security easy to add later.
- **Customers belong to a business, not globally.** This avoids cross-tenant data sharing and privacy problems. The same person at two businesses is two rows. If you later want a global account, add a nullable `user_id`.
- **Double-booking is prevented in the database.** The `EXCLUDE USING gist` constraint on `(practitioner_id, tstzrange)` is race-safe, unlike an app-level check. It applies only to `pending` and `confirmed` rows, so cancelled slots are reusable. The upper bound of `tstzrange` is exclusive, so back-to-back appointments are allowed.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are local wall-clock times, interpreted in `businesses.timezone`, so DST changes don't shift them.
- **Money as integer cents plus currency.** This avoids float rounding. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **`ends_at` is stored, not derived.** It is set from the service duration at booking. Later duration edits don't change existing bookings, and range queries stay simple.
- **`practitioner_services` join table.** It models many-to-many: who can perform what. Availability search joins it with working hours, time off and existing appointments.
- **Soft state, not soft delete.** `is_active` on practitioners and services, and `status` on appointments, keep history intact. Appointment foreign keys have no cascade, so you can't accidentally delete bookings by deleting a practitioner.
- **Identity columns and `citext`.** `GENERATED ALWAYS AS IDENTITY` is the modern replacement for `serial`. `citext` makes emails case-insensitive without a lower() index. Swap in `uuid` primary keys if IDs are exposed publicly.
- **Deposits and refunds are separate tables.** `payments` is one row per deposit charge. `refunds` allows many rows per payment, so partial refunds work. Amounts are integer cents. The deposit amount is snapshotted on the appointment, like price.
- **Provider is the source of truth for money movement.** `provider_payment_id` and `provider_refund_id` are unique, so webhook retries can't create duplicates. `idempotency_key` makes client retries safe. Update `status` from webhooks, not from the browser redirect.
- **Refund cap enforced in the DB.** A trigger locks the payment row and rejects refunds that would total more than the amount paid. `payments.status` (`partially_refunded` / `refunded`) is meant to be set by the app when a refund succeeds.
- **No cascade on payment foreign keys.** Financial records survive appointment or practitioner cleanup.
- **Tags are per business and many-to-many.** `tags` holds the labels (unique case-insensitive name per business); `customer_tags` links them to customers. Composite foreign keys stop a customer from getting another business's tag. Deleting a tag or customer removes only the links. To tag other things later (appointments, services), add a similar join table.
- **Not included (add as needed):** refund policy rules (e.g. full refund only if cancelled 24h ahead; enforce in app code), balance payment at the visit, payouts, reminders and notifications, a login/users table, resources such as rooms, multi-location, and recurring appointments.
