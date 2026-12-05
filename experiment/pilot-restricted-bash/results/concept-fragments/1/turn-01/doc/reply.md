# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every child table carries `business_id` so tenant isolation is enforceable by constraint.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## Businesses and staff

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','admin','staff')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                      -- target for composite FKs
  UNIQUE (business_id, email)
);

CREATE TABLE staff_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id    uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                     -- local to businesses.timezone
  end_time    time NOT NULL,
  CHECK (end_time > start_time)
);
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- which staff can perform which services
CREATE TABLE staff_services (
  staff_id    uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  service_id  uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (staff_id, service_id)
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
  UNIQUE (business_id, email)
);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  staff_id     uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),

  -- same-tenant guarantees
  FOREIGN KEY (business_id, staff_id)    REFERENCES staff(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a staff member cannot have overlapping active appointments
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_staff_start_idx    ON appointments (staff_id, starts_at);
```

## Rationale

- **Double-booking is prevented by the database.** The `EXCLUDE ... gist` constraint rejects overlapping `pending`/`confirmed` appointments for one staff member, so races between concurrent requests can't slip through. Cancelled and no-show rows drop out of the constraint and keep history.
- **Tenant integrity via composite FKs.** `(business_id, x_id)` references stop an appointment from pointing at a staff member, service or customer from a different business. It also makes row-level security simple (`business_id = current_setting(...)`).
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. `businesses.timezone` is used to interpret `staff_working_hours` and to render times.
- **`ends_at` is stored, not derived.** If a service's duration changes later, existing appointments keep their original length. `price_cents`/`currency` are snapshotted for the same reason.
- **Customers are per business.** The same person at two businesses is two rows. That avoids cross-tenant data sharing. Add a global `users` table later if you want customer logins across businesses.
- **`staff_services` join table** models who can perform what, which is needed for availability queries.
- **Money as integer cents** plus a currency code, so there are no float rounding issues.
- **Text + CHECK instead of enums.** It is easier to change statuses in a migration. `citext` makes emails case-insensitive.
- **Soft state, not soft deletes.** `is_active` and `status` retire staff, services and appointments without breaking history. FKs from `appointments` have no cascade, so records with bookings can't be deleted by accident.
- **Not included, on purpose:** time off or holidays, recurring appointments, payments, reminders. Each fits as a new table keyed on `staff_id` or `appointment_id`.
