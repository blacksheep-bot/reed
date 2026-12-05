# Bookings App – Postgres Schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;

-- ───────── businesses ─────────
CREATE TABLE businesses (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text        NOT NULL,
  slug         citext      NOT NULL UNIQUE,
  timezone     text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email        citext,
  phone        text,
  currency     char(3)     NOT NULL DEFAULT 'USD',
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ───────── staff ─────────
CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','admin','staff')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                      -- target for composite FKs
  UNIQUE (business_id, email)
);

-- ───────── staff working hours (weekly recurring) ─────────
CREATE TABLE staff_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id     bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,                -- local to business timezone
  end_time     time     NOT NULL,
  CHECK (end_time > start_time)
);

-- ───────── time off / blocked time ─────────
CREATE TABLE staff_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id     bigint      NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period       tstzrange   NOT NULL,
  reason       text
);

-- ───────── services ─────────
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  staff_id     bigint NOT NULL REFERENCES staff(id)    ON DELETE CASCADE,
  service_id   bigint NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  price_cents_override integer CHECK (price_cents_override >= 0),
  PRIMARY KEY (staff_id, service_id)
);

-- ───────── customers (scoped per business) ─────────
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

-- ───────── appointments ─────────
CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  staff_id      bigint      NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        text        NOT NULL DEFAULT 'confirmed'
                CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),

  -- tenant-safe FKs: every referenced row must belong to the same business
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a staff member cannot be double-booked
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON staff (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;
CREATE INDEX ON staff_working_hours (staff_id, weekday);
CREATE INDEX ON staff_time_off USING gist (staff_id, period);
```

## Rationale

- **Multi-tenant by `business_id`.** Staff, services, customers and appointments all carry it. Appointments use composite foreign keys `(business_id, x_id)`, so the database rejects a booking that mixes rows from different businesses.
- **No double-booking in the DB.** The `EXCLUDE USING gist` constraint on `(staff_id, time range)` stops race conditions that app-level checks miss. It only applies to `pending` and `confirmed` rows, so cancelled slots are free again. The half-open range `[)` allows back-to-back appointments.
- **`timestamptz` for instants, `time` for working hours.** Appointments are stored as absolute instants. Weekly hours are local wall-clock times, interpreted in `businesses.timezone` so they stay correct across DST.
- **Price snapshot and stored `ends_at`.** `appointments.price_cents` freezes the price when booked, so later service edits don't change history. `ends_at` is stored rather than derived, so changing a service's duration doesn't move existing bookings.
- **Money as integer cents** plus a currency on the business, which avoids float rounding.
- **`staff_services` join table** is many-to-many, with an optional per-staff price override.
- **Customers are per-business**, which keeps tenant data isolated and simple. If you later want cross-business accounts, add a `users` table and a nullable `customers.user_id`.
- **Soft deactivation (`is_active`, `status`) instead of deletes** on staff, services and appointments, so history stays intact. Foreign keys from appointments have no cascade, so deleting a staff member with bookings fails.
- **Text + CHECK instead of enums** for `status` and `role`. It is easier to migrate when values change.
- **`citext` emails** give case-insensitive uniqueness.
- **Left out for brevity:** payments, reminders and notifications, recurring appointments, multi-location businesses, auth and users, and row-level security. Row-level security on `business_id` is a natural next step.
