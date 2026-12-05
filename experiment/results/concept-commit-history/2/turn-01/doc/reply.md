# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

-- staff
CREATE TABLE staff (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext      NOT NULL,
  phone        text,
  role         text        NOT NULL DEFAULT 'staff',  -- 'owner' | 'admin' | 'staff'
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, email),
  UNIQUE (business_id, id)                            -- target for composite FKs
);

-- staff weekly working hours (one row per block)
CREATE TABLE staff_availability (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,   -- local to business timezone
  end_time    time     NOT NULL,
  CHECK (end_time > start_time)
);

-- services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id),
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  active           boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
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
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- appointments
CREATE TABLE appointments (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint             NOT NULL,
  staff_id          bigint             NOT NULL,
  service_id        bigint             NOT NULL,
  customer_id       bigint             NOT NULL,
  starts_at         timestamptz        NOT NULL,
  ends_at           timestamptz        NOT NULL,
  status            appointment_status NOT NULL DEFAULT 'pending',
  price_cents       integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking
  currency          char(3)            NOT NULL,
  notes             text,
  cancelled_at      timestamptz,
  cancellation_reason text,
  created_at        timestamptz        NOT NULL DEFAULT now(),
  updated_at        timestamptz        NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- all parents must belong to the same business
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
CREATE INDEX ON staff (business_id) WHERE active;
CREATE INDEX ON services (business_id) WHERE active;
```

## Rationale

- **Multi-tenancy by `business_id`.** Every tenant-owned table carries it, so queries, row-level security and sharding are straightforward. Customers are per business (same person at two businesses = two rows), which avoids cross-tenant data leakage.
- **Composite FKs on `appointments`.** `(business_id, staff_id)` etc. guarantee an appointment can't link a staff member, service or customer from a different business. This needs the `UNIQUE (business_id, id)` constraints on the parents.
- **No double-booking in the database.** The `EXCLUDE ... gist` constraint rejects overlapping active appointments for the same staff member, even under concurrent requests. Cancelled, completed and no-show rows are excluded so they don't block slots. If you want buffers to block time, fold `buffer_minutes` into `ends_at` or use a separate blocked range.
- **`timestamptz` everywhere**, with the IANA timezone on `businesses`. Weekly availability uses local `time` values and is converted using that timezone, which handles DST correctly.
- **Price snapshot on the appointment.** Later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived for the same reason.
- **Money as integer cents** plus a currency code, so there are no float rounding errors.
- **`staff_services` join table** models many-to-many skills. `staff_availability` handles recurring hours; add a `staff_time_off` table (same shape, with timestamptz range) when you need holidays or exceptions.
- **Soft deletion/deactivation** (`deleted_at`, `active`) instead of hard deletes, so historical appointments keep valid references. Hence no `ON DELETE CASCADE` on the main entities.
- **`citext` emails** give case-insensitive uniqueness without lowercasing in application code.
- **Identity bigints** over UUIDs for compactness and index locality. Switch to UUIDs if IDs are exposed publicly and enumeration is a concern.
- **Not included yet** (add as needed): payments/deposits, reminders/notifications, recurring appointments, a separate `users`/auth table (staff and customers can link to it later), multi-location businesses.
