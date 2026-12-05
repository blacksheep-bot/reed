# Bookings App – Postgres Schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraint
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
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
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                       -- target for composite FKs
  UNIQUE (business_id, email)
);

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL REFERENCES businesses(id),
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),
  currency         char(3)     NOT NULL DEFAULT 'USD',
  active           boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- Which staff can perform which services
CREATE TABLE staff_services (
  business_id bigint NOT NULL,
  staff_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring working hours (local time in business timezone)
CREATE TABLE staff_availability (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint   NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time)
);

-- One-off time off / blocked time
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
  -- no double-booking a staff member
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON staff (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON staff_availability (staff_id, weekday);
CREATE INDEX ON staff_time_off USING gist (staff_id, during);
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
```

## Rationale

- **Multi-tenancy via `business_id`.** Every tenant-owned table carries it. Composite FKs `(business_id, x_id)` make it impossible for an appointment to link a staff member, service, or customer from a different business.
- **No double-booking at the DB level.** The `EXCLUDE USING gist` constraint on `(staff_id, tstzrange)` rejects overlapping active appointments even under concurrent inserts. Cancelled, completed, and no-show rows are excluded so slots can be rebooked. This needs `btree_gist`.
- **`timestamptz` everywhere**, with the business's IANA `timezone` stored on `businesses`. Weekly availability uses local `time` and is interpreted in that zone, so DST works correctly.
- **Money as integer cents** plus a currency code. The appointment copies price and currency from the service at booking time, so later price changes don't rewrite history. `ends_at` is likewise stored, not derived, for the same reason.
- **`staff_services` join table** models who can do what. Availability and time-off are separate tables, so slot search = availability − time off − existing appointments.
- **Customers are per business**, with unique `(business_id, email)`. Postgres treats NULLs as distinct, so customers without email are fine. If you want a global login identity later, add a `users` table and link to it.
- **Status as `text` + CHECK** rather than a native enum, because it's easier to change. Soft-delete (`deleted_at`) is on businesses only. Elsewhere use `active` flags, and don't cascade deletes onto appointments, which preserves history.
- **Not included (add as needed):** `updated_at` triggers, row-level security keyed on `business_id`, payments, reminders/notifications, recurring appointments, multi-location, and a `users` auth table.
