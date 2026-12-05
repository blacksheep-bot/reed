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

CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff',  -- 'owner' | 'manager' | 'staff'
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
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  business_id  bigint NOT NULL,
  staff_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- recurring weekly working hours (local time in the business timezone)
CREATE TABLE staff_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id     bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  CHECK (end_time > start_time)
);

-- one-off time off / blocked time
CREATE TABLE staff_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id     bigint      NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  reason       text,
  CHECK (ends_at > starts_at)
);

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

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  staff_id      bigint      NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        appointment_status NOT NULL DEFAULT 'pending',
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency      char(3)     NOT NULL,
  customer_note text,
  cancelled_at  timestamptz,
  cancel_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- a staff member cannot have overlapping active appointments
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON appointments (staff_id, starts_at);
CREATE INDEX ON staff (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;
```

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every tenant-owned table carries it. Composite unique keys `(business_id, id)` plus composite foreign keys make it impossible for an appointment to link a staff member from one business to a customer from another. It also makes row-level security easy to add later.
- **Customers belong to a business, not globally.** This avoids cross-tenant data sharing and privacy problems. The same person at two businesses is two rows. If you later want a global account, add a nullable `user_id`.
- **Double-booking is prevented in the database.** The `EXCLUDE USING gist` constraint on `(staff_id, tstzrange)` is race-safe, unlike an app-level check. It applies only to `pending` and `confirmed` rows, so cancelled slots are reusable. The upper bound of `tstzrange` is exclusive, so back-to-back appointments are allowed.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are local wall-clock times, interpreted in `businesses.timezone`, so DST changes don't shift them.
- **Money as integer cents plus currency.** This avoids float rounding. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **`ends_at` is stored, not derived.** It is set from the service duration at booking. Later duration edits don't change existing bookings, and range queries stay simple.
- **`staff_services` join table.** It models many-to-many: who can perform what. Availability search joins it with working hours, time off and existing appointments.
- **Soft state, not soft delete.** `is_active` on staff and services, and `status` on appointments, keep history intact. Appointment foreign keys have no cascade, so you can't accidentally delete bookings by deleting a staff member.
- **Identity columns and `citext`.** `GENERATED ALWAYS AS IDENTITY` is the modern replacement for `serial`. `citext` makes emails case-insensitive without a lower() index. Swap in `uuid` primary keys if IDs are exposed publicly.
- **Not included (add as needed):** payments, reminders and notifications, a login/users table, resources such as rooms, multi-location, and recurring appointments.
