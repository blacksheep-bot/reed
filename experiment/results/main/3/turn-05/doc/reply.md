# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending','confirmed','completed','cancelled','no_show');

CREATE TYPE payment_status AS ENUM
  ('pending','succeeded','failed','refunded','partially_refunded');
CREATE TYPE refund_status AS ENUM ('pending','succeeded','failed');

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- deposit required to book
  is_active        boolean       NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id bigint NOT NULL,
  practitioner_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- recurring weekly availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint   NOT NULL,
  practitioner_id    bigint   NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- one-off blocks: vacation, sick leave, etc.
CREATE TABLE practitioner_time_off (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint    NOT NULL,
  practitioner_id    bigint    NOT NULL,
  period      tstzrange NOT NULL,
  reason      text,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- tags a business can apply to its customers (e.g. 'VIP', 'allergy')
CREATE TABLE tags (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext      NOT NULL,
  color       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id bigint      NOT NULL,
  customer_id bigint      NOT NULL,
  tag_id      bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id);

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint             NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id     bigint             NOT NULL,
  service_id   bigint             NOT NULL,
  customer_id  bigint             NOT NULL,
  starts_at    timestamptz        NOT NULL,
  ends_at      timestamptz        NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot
  currency     char(3)            NOT NULL,
  deposit_cents integer           NOT NULL DEFAULT 0,  -- snapshot of required deposit
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz        NOT NULL DEFAULT now(),
  updated_at   timestamptz        NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),   -- target for payments' composite FK
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

-- deposits taken from customers
CREATE TABLE payments (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint         NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id bigint         NOT NULL,
  customer_id    bigint         NOT NULL,
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),
  currency       char(3)        NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  provider       text           NOT NULL,          -- e.g. 'stripe'
  provider_ref   text           NOT NULL,          -- charge / payment intent id
  idempotency_key text          NOT NULL,
  paid_at        timestamptz,
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_ref),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id)
);

-- full or partial refunds against a payment
CREATE TABLE refunds (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint        NOT NULL,
  payment_id   bigint        NOT NULL,
  amount_cents integer       NOT NULL CHECK (amount_cents > 0),
  currency     char(3)       NOT NULL,
  status       refund_status NOT NULL DEFAULT 'pending',
  reason       text,
  provider_ref text,
  refunded_at  timestamptz,
  created_at   timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (provider_ref),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON refunds (payment_id);

CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id, phone);
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);
CREATE INDEX ON payments (business_id, customer_id);
```

## Rationale

- **Multi-tenancy via `business_id`.** Every table except `businesses` itself (the tenant root) carries a `NOT NULL business_id`, including the child tables `practitioner_working_hours` and `practitioner_time_off`. Composite foreign keys such as `(business_id, practitioner_id)` make it impossible for an appointment to link a practitioner, service or customer from a different business. This also makes row-level security simple.
- **Double-booking prevented by the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` everywhere, with the timezone on the business.** Instants are stored in UTC. Recurring working hours use `time` plus `weekday`, interpreted in `businesses.timezone`, so DST is handled at query time.
- **Stored `ends_at`.** It is derived from the service duration at booking time. Later changes to a service's length or price don't rewrite history. Price and currency are also snapshotted on the appointment.
- **Money as integer cents** with a currency code, which avoids float errors.
- **`practitioner_services` join table** models many-to-many skills. Working hours and time off are separate so availability can be computed as working hours minus time off minus existing appointments.
- **Deposits and refunds.** `services.deposit_cents` sets the required deposit and is snapshotted onto the appointment. `payments` records each deposit charge. `refunds` is a separate table, so a payment can have several partial refunds and the ledger is never edited. `payments.status` is a cache; the source of truth is the payment plus its succeeded refunds.
- **Payment safety.** `(provider, provider_ref)` is unique so webhook retries can't create duplicates. `idempotency_key` guards against double-charging on client retries. Payment and refund rows are never deleted, and the foreign keys have no cascade from appointments.
- **Refund limit not in DDL.** "Sum of succeeded refunds ≤ payment amount" needs a trigger or a locked check (`SELECT ... FOR UPDATE` on the payment) in the refund code path. A plain CHECK can't see other rows.
- **Card data stays with the provider.** Only provider IDs are stored, never card numbers, which keeps PCI scope small.
- **Customers scoped per business.** The same person at two businesses is two rows, which avoids cross-tenant data sharing. Email is unique per business but nullable, since some customers book by phone only.
- **Tags.** `tags` are defined per business (name unique, case-insensitive). `customer_tags` is a join table with composite FKs on `business_id`, so a customer can't get another business's tag. Deleting a tag or customer removes the links only. `customer_tags (tag_id)` index supports "all customers with tag X".
- **Soft deactivation (`is_active`)** for practitioners and services instead of deletion, so past appointments stay valid. The appointment foreign keys have no cascade for that reason.
- **Identity bigint keys, `citext` emails, and an enum for status.** For multiple locations, add `location_id` to practitioners and appointments.
