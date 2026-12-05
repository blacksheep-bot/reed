# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending','confirmed','completed','cancelled','no_show');

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name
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
  role         text        NOT NULL DEFAULT 'staff',
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  business_id bigint NOT NULL,
  staff_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- recurring weekly availability, in the business's local time
CREATE TABLE staff_working_hours (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time time     NOT NULL,
  end_time   time     NOT NULL,
  CHECK (end_time > start_time)
);

-- one-off blocks: vacation, sick leave, etc.
CREATE TABLE staff_time_off (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id  bigint    NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period    tstzrange NOT NULL,
  reason    text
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
  business_id  bigint             NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  staff_id     bigint             NOT NULL,
  service_id   bigint             NOT NULL,
  customer_id  bigint             NOT NULL,
  starts_at    timestamptz        NOT NULL,
  ends_at      timestamptz        NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot
  currency     char(3)            NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz        NOT NULL DEFAULT now(),
  updated_at   timestamptz        NOT NULL DEFAULT now(),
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

CREATE INDEX ON staff (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON customers (business_id, phone);
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON staff_time_off USING gist (staff_id, period);
```

## Rationale

- **Multi-tenancy via `business_id`.** Every tenant-owned table carries it. Composite foreign keys such as `(business_id, staff_id)` make it impossible for an appointment to link a staff member, service or customer from a different business. This also makes row-level security simple.
- **Double-booking prevented by the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same staff member, even under concurrent requests. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` everywhere, with the timezone on the business.** Instants are stored in UTC. Recurring working hours use `time` plus `weekday`, interpreted in `businesses.timezone`, so DST is handled at query time.
- **Stored `ends_at`.** It is derived from the service duration at booking time. Later changes to a service's length or price don't rewrite history. Price and currency are also snapshotted on the appointment.
- **Money as integer cents** with a currency code, which avoids float errors.
- **`staff_services` join table** models many-to-many skills. Working hours and time off are separate so availability can be computed as working hours minus time off minus existing appointments.
- **Customers scoped per business.** The same person at two businesses is two rows, which avoids cross-tenant data sharing. Email is unique per business but nullable, since some customers book by phone only.
- **Soft deactivation (`is_active`)** for staff and services instead of deletion, so past appointments stay valid. The appointment foreign keys have no cascade for that reason.
- **Identity bigint keys, `citext` emails, and an enum for status.** Add an `audit`/`payments` table or `locations` later as needed. For multiple locations, add `location_id` to staff and appointments.
