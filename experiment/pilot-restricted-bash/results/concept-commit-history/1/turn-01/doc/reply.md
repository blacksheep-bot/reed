# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',  -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','admin','staff')),
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                -- target for composite FKs
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL REFERENCES businesses(id),
  name            text        NOT NULL,
  description     text,
  duration_min    integer     NOT NULL CHECK (duration_min > 0),
  buffer_min      integer     NOT NULL DEFAULT 0 CHECK (buffer_min >= 0),
  price_cents     integer     NOT NULL CHECK (price_cents >= 0),
  currency        char(3)     NOT NULL DEFAULT 'USD',
  active          boolean     NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  business_id  bigint NOT NULL,
  staff_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id)
);

-- recurring weekly working hours (local time in the business timezone)
CREATE TABLE staff_availability (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time)
);

-- time off / one-off blocks
CREATE TABLE staff_time_off (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id  bigint    NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  during    tstzrange NOT NULL,
  reason    text
);

CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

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
  currency      char(3)     NOT NULL,
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a staff member
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON staff (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON staff_time_off USING gist (staff_id, during);
```

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Each tenant table carries it, and composite FKs `(business_id, x_id)` make it impossible for an appointment to link a staff member, service or customer from a different business. It also makes row-level security or per-tenant queries simple.
- **Double-booking prevented by the database.** The `EXCLUDE ... gist` constraint on `(staff_id, tstzrange)` is race-free, unlike an app-level check. It only applies to `pending`/`confirmed`, so cancelled slots free up. Add buffer time to `ends_at` if you want it enforced.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly availability is local wall-clock time, interpreted in `businesses.timezone`, which keeps it correct across DST.
- **Price and currency snapshotted on the appointment.** Later edits to a service don't rewrite history. Money is integer cents.
- **Customers are per business.** The same person at two businesses is two rows. This avoids cross-tenant data leakage. If you want a global identity or login later, add a `users` table and link to it.
- **`staff_services` join table** models who can do what. Availability and time off are separate tables so slot search is "working hours minus time off minus existing appointments".
- **Text plus CHECK instead of enums** for `status` and `role`. It's easier to migrate. `citext` makes emails case-insensitive.
- **Soft delete only on businesses; `active` flags on staff and services.** Appointments keep referencing them, so no hard deletes and no orphaned history.
- **Not included (add as needed):** payments, reminders and notifications, recurring appointments, multi-location, and staff login and auth.
