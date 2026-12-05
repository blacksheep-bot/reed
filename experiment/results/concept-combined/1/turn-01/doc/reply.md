# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, staff, services, customers and appointments. Two small join tables (`staff_services`, `staff_hours`) are added because appointments need them to be useful.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## businesses and staff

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

CREATE TABLE staff (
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
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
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

-- which staff can perform which services
CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- weekly recurring availability, in the business's local time
CREATE TABLE staff_hours (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id   uuid     NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time time     NOT NULL,
  end_time   time     NOT NULL,
  CHECK (end_time > start_time)
);
```

## appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL,
  staff_id     uuid        NOT NULL,
  service_id   uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),

  -- every reference must belong to the same business
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a staff member cannot have overlapping active appointments
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_service_idx        ON appointments (service_id);
```

## Rationale

- **Tenancy via `business_id` everywhere.** Composite FKs `(business_id, x_id)` make it impossible for an appointment to link a staff member, service or customer from a different business. It also makes row-level security simple to add.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(staff_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `staff_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **Soft deactivation (`is_active`) over deletes** for staff and services, so historical appointments keep their references. Appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Left out for now:** time off and holidays (add a `staff_time_off` table with a `tstzrange`), customer login/auth, payments, and recurring appointments. Use a trigger or app code for `updated_at`.
