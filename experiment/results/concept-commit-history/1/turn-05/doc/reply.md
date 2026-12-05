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

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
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

-- Which practitioners can perform which services (many-to-many)
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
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

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint     NOT NULL,
  practitioner_id   bigint      NOT NULL,
  period     tstzrange   NOT NULL,
  reason     text,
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

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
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
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner while the appointment is active
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id);
-- Deposit policy per service: fixed amount in cents (0 = no deposit)
ALTER TABLE services ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

-- Money taken from a customer (deposits now; the same table can hold balance payments later)
CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  appointment_id     bigint      NOT NULL,
  kind               text        NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit','balance')),
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  currency           char(3)     NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text        NOT NULL,          -- e.g. 'stripe'
  provider_payment_id text,                         -- processor's charge / intent id
  idempotency_key    text        NOT NULL,          -- prevents double charges on retry
  paid_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, amount_cents),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_payment_id),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id)
);

-- Money returned to a customer; many partial refunds per payment are allowed
CREATE TABLE refunds (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  payment_id         bigint      NOT NULL,
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  reason             text,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider_refund_id text,
  idempotency_key    text        NOT NULL,
  issued_by          bigint,                            -- NULL = automatic (e.g. cancellation policy)
  refunded_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_refund_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id),
  FOREIGN KEY (business_id, issued_by)  REFERENCES practitioners(business_id, id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (business_id, created_at);
CREATE INDEX ON refunds (payment_id);
CREATE INDEX ON refunds (business_id);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period);
CREATE INDEX ON practitioner_time_off (business_id);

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
  tagged_by    bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE,
  FOREIGN KEY (business_id, tagged_by)   REFERENCES practitioners(business_id, id)
);

CREATE INDEX ON customer_tags (tag_id, customer_id);  -- "all customers with tag X"
```

(`citext` also needs `CREATE EXTENSION IF NOT EXISTS citext;`.)

## Rationale

- **Multi-tenant by `business_id`.** Every table except `businesses` (the tenant root) carries a `NOT NULL business_id`, including the join and child tables (`practitioner_services`, `practitioner_working_hours`, `practitioner_time_off`, `payments`, `refunds`, `customer_tags`). Every parent table has `UNIQUE (business_id, id)` and every cross-table foreign key is composite `(business_id, parent_id)`, so a row can't reference another business's data, even via `issued_by` or `tagged_by`.
- **Idempotency keys are unique per business**, not globally, so one tenant's key can't collide with or reveal another's. Processor ids (`provider_payment_id`, `provider_refund_id`) stay globally unique because the processor issues them.
- **Row-level security (optional hardening):** enable RLS on each table with `USING (business_id = current_setting('app.business_id')::bigint)` and set that per request, so a missing `WHERE` in app code can't leak across tenants.
- **No double-booking in the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed and no-show rows are excluded so slots free up.
- **`timestamptz` for instants, business `timezone` for rules.** Appointments are stored as absolute times. Working hours are local `time` values interpreted in the business's IANA timezone, so DST is handled correctly.
- **Price and currency snapshot on the appointment.** Later edits to a service don't rewrite history. Money is integer cents.
- **`practitioner_services` join table** lets you offer only the services each practitioner can perform.
- **Customers are per business.** The same person at two businesses is two rows, which keeps data isolated and simple. Email is unique per business but nullable (phone-only walk-ins).
- **Soft deactivation (`is_active`) over deletes** for practitioners and services, because appointments reference them without cascade.
- **Text + CHECK instead of enums** for `status` and `role`: easier to migrate.
- **Identity bigint keys** are simple and fast. Swap in UUIDs if IDs are exposed publicly.
- **Payments and refunds are separate append-only rows.** A deposit is a `payments` row; each refund is its own `refunds` row pointing at it. Partial and repeated refunds work, and nothing is edited in place, so the audit trail stays intact. Net paid = succeeded payments minus succeeded refunds.
- **Over-refund guard.** A CHECK can't sum across rows. Enforce `sum(refunds) <= payment.amount_cents` in the refund transaction by locking the payment row (`SELECT ... FOR UPDATE`) before inserting, or with a trigger.
- **Deposit amount comes from `services.deposit_cents`**, copied into the payment when it's taken, so later price changes don't affect existing bookings.
- **Idempotency keys are unique** (per business) on both tables, so a retried request or duplicate webhook can't charge or refund twice. Processor ids are unique too.
- **Card details are never stored.** Only the processor's ids are kept (PCI scope stays with the processor).
- **Refund policy (e.g. full refund if cancelled 24h ahead) lives in app code.** It creates the `refunds` row, with `issued_by` NULL for automatic ones.
- **Tags are per business and many-to-many.** `tags` holds the labels (case-insensitive unique name per business, optional hex color); `customer_tags` links them. Composite FKs stop a customer being given another business's tag. Deleting a tag removes its links; `tagged_by` records who applied it.
- **Not included (add as needed):** user auth/accounts, reminders/notifications, multi-location, recurring appointments, and a status history table.
