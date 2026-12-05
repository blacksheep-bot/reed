# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for staff, services, customers and appointments. Requires Postgres 13+ with the `citext` and `btree_gist` extensions.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE staff (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  role        text NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','admin','staff')),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)                   -- NULLs allowed multiple times
);
```

## Supporting tables (who does what, and when)

```sql
CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE staff_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                    -- local to businesses.timezone
  end_time    time NOT NULL,
  CHECK (end_time > start_time)
);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  staff_id     uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a staff member
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_staff_start_idx    ON appointments (staff_id, starts_at);
```

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Child tables carry it directly, and composite FKs `(business_id, x_id)` make it impossible for an appointment to reference another tenant's staff, service or customer. It also gives a simple hook for row-level security.
- **UUID primary keys.** Safe to expose in URLs and APIs, with no enumeration. Swap to `bigint identity` if you prefer smaller indexes.
- **`timestamptz` for all instants, IANA timezone per business.** Store UTC, convert for display. Working hours are local `time` values, resolved against `businesses.timezone` so DST is handled correctly.
- **Overlap prevention in the database.** The `EXCLUDE` constraint with `tstzrange` stops double-booking even under concurrent requests. It ignores cancelled, completed and no-show rows, so those slots free up. If service buffers should block time, include them in `ends_at` or in the range expression.
- **Price and currency snapshot on the appointment.** Later changes to a service's price don't rewrite history. Money is integer minor units, not floats.
- **Duration is not duplicated beyond `starts_at`/`ends_at`.** `services.duration_minutes` is the default used to compute `ends_at` at booking time, and the appointment keeps its own end time.
- **`staff_services` join table** limits which staff can perform which services.
- **Customers are scoped per business**, so the same person at two businesses is two rows. This avoids cross-tenant data sharing. Add a global `users` table later if customers need a login across businesses.
- **Soft delete only where it matters** (`businesses.deleted_at`). Staff and services use `is_active` so historical appointments keep valid references. Appointment FKs have no cascade, which blocks deleting staff, services or customers who have history.
- **Not included (add as needed):** payments, reminders and notifications, recurring appointments, staff time off or blocked slots, multiple locations, and audit logs.
