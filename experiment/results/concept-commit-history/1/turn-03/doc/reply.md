# Bookings app: Postgres schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap exclusion constraint

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','admin','staff')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name              text          NOT NULL,
  description       text,
  duration_minutes  integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes    integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents       integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency          char(3)       NOT NULL DEFAULT 'USD',
  is_active         boolean       NOT NULL DEFAULT true,
  created_at        timestamptz   NOT NULL DEFAULT now(),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- Which staff can perform which services (many-to-many)
CREATE TABLE staff_services (
  business_id  bigint NOT NULL,
  staff_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE staff_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time)
);

-- One-off time off / blocked time
CREATE TABLE staff_time_off (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   bigint      NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period     tstzrange   NOT NULL,
  reason     text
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

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  staff_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text        NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a staff member while the appointment is active
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON staff (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id);
-- Deposit policy per service: fixed amount in cents (0 = no deposit)
ALTER TABLE services ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

-- Money taken from a customer (deposits now; the same table can hold balance payments later)
CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  appointment_id     bigint      NOT NULL REFERENCES appointments(id),
  kind               text        NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit','balance')),
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  currency           char(3)     NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text        NOT NULL,          -- e.g. 'stripe'
  provider_payment_id text,                         -- processor's charge / intent id
  idempotency_key    text        NOT NULL UNIQUE,   -- prevents double charges on retry
  paid_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, amount_cents),
  UNIQUE (provider, provider_payment_id),
  FOREIGN KEY (business_id) REFERENCES businesses(id)
);

-- Money returned to a customer; many partial refunds per payment are allowed
CREATE TABLE refunds (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id         bigint      NOT NULL REFERENCES payments(id),
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  reason             text,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider_refund_id text,
  idempotency_key    text        NOT NULL UNIQUE,
  issued_by          bigint      REFERENCES staff(id),  -- NULL = automatic (e.g. cancellation policy)
  refunded_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_refund_id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (business_id, created_at);
CREATE INDEX ON refunds (payment_id);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON staff_time_off USING gist (staff_id, period);

-- Tags are defined per business; applied to customers via a join table
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL CHECK (length(btrim(name::text)) > 0),
  color        text        CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  tagged_by    bigint      REFERENCES staff(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (tag_id, customer_id);  -- "all customers with tag X"
```

(`citext` also needs `CREATE EXTENSION IF NOT EXISTS citext;`.)

## Rationale

- **Multi-tenant by `business_id`.** Staff, services, customers and appointments all carry it. Composite foreign keys `(business_id, id)` make it impossible for an appointment to link a staff member from one business to a customer of another.
- **No double-booking in the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same staff member, even under concurrent requests. Cancelled, completed and no-show rows are excluded so slots free up.
- **`timestamptz` for instants, business `timezone` for rules.** Appointments are stored as absolute times. Working hours are local `time` values interpreted in the business's IANA timezone, so DST is handled correctly.
- **Price and currency snapshot on the appointment.** Later edits to a service don't rewrite history. Money is integer cents.
- **`staff_services` join table** lets you offer only the services each staff member can perform.
- **Customers are per business.** The same person at two businesses is two rows, which keeps data isolated and simple. Email is unique per business but nullable (phone-only walk-ins).
- **Soft deactivation (`is_active`) over deletes** for staff and services, because appointments reference them without cascade.
- **Text + CHECK instead of enums** for `status` and `role`: easier to migrate.
- **Identity bigint keys** are simple and fast. Swap in UUIDs if IDs are exposed publicly.
- **Payments and refunds are separate append-only rows.** A deposit is a `payments` row; each refund is its own `refunds` row pointing at it. Partial and repeated refunds work, and nothing is edited in place, so the audit trail stays intact. Net paid = succeeded payments minus succeeded refunds.
- **Over-refund guard.** A CHECK can't sum across rows. Enforce `sum(refunds) <= payment.amount_cents` in the refund transaction by locking the payment row (`SELECT ... FOR UPDATE`) before inserting, or with a trigger.
- **Deposit amount comes from `services.deposit_cents`**, copied into the payment when it's taken, so later price changes don't affect existing bookings.
- **Idempotency keys are unique** on both tables, so a retried request or duplicate webhook can't charge or refund twice. Processor ids are unique too.
- **Card details are never stored.** Only the processor's ids are kept (PCI scope stays with the processor).
- **Refund policy (e.g. full refund if cancelled 24h ahead) lives in app code.** It creates the `refunds` row, with `issued_by` NULL for automatic ones.
- **Tags are per business and many-to-many.** `tags` holds the labels (case-insensitive unique name per business, optional hex color); `customer_tags` links them. Composite FKs stop a customer being given another business's tag. Deleting a tag removes its links; `tagged_by` records who applied it.
- **Not included (add as needed):** user auth/accounts, reminders/notifications, multi-location, recurring appointments, and a status history table.
