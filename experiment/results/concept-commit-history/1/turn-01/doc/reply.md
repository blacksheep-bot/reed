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
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON staff_time_off USING gist (staff_id, period);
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
- **Not included (add as needed):** user auth/accounts, payments, reminders/notifications, multi-location, recurring appointments, and a status history table.
