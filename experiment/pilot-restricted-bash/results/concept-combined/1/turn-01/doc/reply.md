# Bookings app: Postgres schema

Multi-tenant: every row belongs to a business. Requires `CREATE EXTENSION IF NOT EXISTS btree_gist; CREATE EXTENSION IF NOT EXISTS citext;`

```sql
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
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)                      -- target for composite FKs
);

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)                   -- NULLs allowed multiple times
);
```

## Scheduling tables

```sql
-- Which staff can perform which services
CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE staff_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  CHECK (end_time > start_time)
);

CREATE TABLE appointments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id   uuid NOT NULL,
  staff_id      uuid NOT NULL,
  service_id    uuid NOT NULL,
  customer_id   uuid NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        appointment_status NOT NULL DEFAULT 'pending',
  price_cents   integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency      char(3) NOT NULL,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz,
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

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON staff_working_hours (staff_id, weekday);
```

## Rationale

- **Tenant isolation in the schema.** Child tables carry `business_id`, and composite FKs `(business_id, id)` make it impossible to book a staff member, service or customer from a different business.
- **No double-booking by constraint.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for one staff member at the database level. This avoids races that app-level checks miss. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are wall-clock times interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price snapshot on appointments.** Editing a service's price later doesn't rewrite history. `ends_at` is stored (start plus duration) for the same reason: changing a service's duration doesn't move past bookings.
- **`staff_services` join table.** Many-to-many: not every staff member does every service.
- **Customers scoped per business.** The same person can be a customer of several businesses without cross-tenant data sharing. Email is `citext`, so uniqueness is case-insensitive.
- **UUID primary keys** are safe to expose in URLs. Small internal tables (working hours) use identity bigints.
- **Soft state, not deletes.** `is_active` on staff and services, and `status` on appointments, keep history intact. Cascades only apply when a whole business is removed.
- **Not included (add as needed):** time-off or exceptions table, staff login/users, payments, reminders/notifications, multiple locations, and Row Level Security policies keyed on `business_id`.
