# Bookings App: Postgres Schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;       -- case-insensitive email

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        text        NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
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
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                            -- target for composite FKs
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

-- services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  staff_id    bigint NOT NULL REFERENCES staff(id)    ON DELETE CASCADE,
  service_id  bigint NOT NULL REFERENCES services(id) ON DELETE CASCADE,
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
  UNIQUE (business_id, email),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

-- appointments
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
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),

  -- tenant-consistent foreign keys
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- no double-booking a staff member
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON staff (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;
```

## Rationale

- **Multi-tenancy via `business_id`.** Staff, services, and customers all belong to one business. The composite unique keys `(business_id, id)` plus composite FKs on `appointments` guarantee an appointment can't mix a staff member from one business with a customer from another, which the database enforces.
- **Double-booking prevented in the DB.** The `EXCLUDE USING gist` constraint on `(staff_id, time range)` is race-free, unlike app-level checks. It applies only to active statuses, so cancelled slots can be rebooked. It needs `btree_gist`.
- **`timestamptz` for instants, IANA timezone on the business.** Appointments are stored as absolute instants. Working hours are local `time` values interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price and currency snapshot on the appointment.** Later edits to a service's price don't rewrite history. `ends_at` is stored too (computed from `duration_minutes` at booking), which keeps the exclusion constraint simple and preserves history if durations change.
- **Money as integer cents.** This avoids float errors. Currency is stored alongside it.
- **Customers per business, not global.** This is simpler and avoids cross-tenant privacy issues. If you later want a shared customer identity or login, add a `users` table and link to it.
- **`citext` for emails.** Uniqueness is case-insensitive. Multiple NULL emails are allowed, since Postgres treats NULLs as distinct in unique constraints.
- **Soft deactivation (`is_active`) over deletes** for staff and services, so appointment history stays intact. FKs from appointments deliberately have no cascade.
- **Enum for status** is compact and validated. If statuses change often, swap for a lookup table.
- **Identity bigint keys** are simple and fast. Use UUIDs instead if IDs are exposed publicly.
- **Not included (add as needed):** time-off or blocked dates (`staff_time_off`), per-staff service price or duration overrides, multi-location, payments, reminders, app users and roles, and an `updated_at` trigger.
