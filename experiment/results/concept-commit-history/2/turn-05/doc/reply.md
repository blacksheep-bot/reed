# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TYPE payment_status AS ENUM
  ('pending', 'succeeded', 'failed', 'refunded', 'partially_refunded');

CREATE TYPE refund_status AS ENUM
  ('pending', 'succeeded', 'failed');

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

-- practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext      NOT NULL,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',  -- 'owner' | 'admin' | 'practitioner'
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, email),
  UNIQUE (business_id, id)                            -- target for composite FKs
);

-- practitioner weekly working hours (one row per block)
CREATE TABLE practitioner_availability (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,   -- local to business timezone
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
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
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3)       NOT NULL DEFAULT 'USD',
  active           boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id bigint NOT NULL,
  practitioner_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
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
  practitioner_id          bigint             NOT NULL,
  service_id        bigint             NOT NULL,
  customer_id       bigint             NOT NULL,
  starts_at         timestamptz        NOT NULL,
  ends_at           timestamptz        NOT NULL,
  status            appointment_status NOT NULL DEFAULT 'pending',
  price_cents       integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking
  deposit_cents     integer            NOT NULL DEFAULT 0,  -- snapshot at booking
  currency          char(3)            NOT NULL,
  notes             text,
  cancelled_at      timestamptz,
  cancellation_reason text,
  created_at        timestamptz        NOT NULL DEFAULT now(),
  updated_at        timestamptz        NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  UNIQUE (business_id, id),
  -- all parents must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

-- tags: per-business labels that can be attached to customers
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         citext      NOT NULL,
  color        text,                                  -- e.g. '#ff8800'
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),
  UNIQUE (business_id, id)
);

-- customer <-> tag (many-to-many, same business enforced)
CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON practitioners (business_id) WHERE active;
CREATE INDEX ON services (business_id) WHERE active;

-- payments: deposits taken against an appointment
CREATE TABLE payments (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id          bigint         NOT NULL,
  appointment_id       bigint         NOT NULL,
  customer_id          bigint         NOT NULL,
  amount_cents         integer        NOT NULL CHECK (amount_cents > 0),
  currency             char(3)        NOT NULL,
  status               payment_status NOT NULL DEFAULT 'pending',
  provider             text           NOT NULL,          -- e.g. 'stripe'
  provider_payment_id  text,                             -- PSP charge / intent id
  idempotency_key      text           NOT NULL,
  failure_reason       text,
  paid_at              timestamptz,
  created_at           timestamptz    NOT NULL DEFAULT now(),
  updated_at           timestamptz    NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key)
);

-- refunds: one or more per payment (partial refunds allowed)
CREATE TABLE refunds (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id         bigint        NOT NULL,
  payment_id          bigint        NOT NULL,
  amount_cents        integer       NOT NULL CHECK (amount_cents > 0),
  status              refund_status NOT NULL DEFAULT 'pending',
  reason              text,
  provider_refund_id  text,
  idempotency_key     text          NOT NULL,
  refunded_at         timestamptz,
  created_at          timestamptz   NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider_refund_id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON refunds  (payment_id);
```

## Rationale

- **Multi-tenancy by `business_id`.** Every tenant-owned table carries it, so queries, row-level security and sharding are straightforward. Customers are per business (same person at two businesses = two rows), which avoids cross-tenant data leakage.
- **Every table is scoped.** `businesses` is the tenant root; all other tables, including the join/child tables `practitioner_availability` and `practitioner_services`, now carry a `NOT NULL business_id`. Every cross-table reference is a composite FK `(business_id, x_id)`, so a row can never point at another tenant's data. For defence in depth, enable Postgres row-level security with a `business_id = current_setting('app.business_id')::bigint` policy on each table (not included here).
- **Composite FKs on `appointments`.** `(business_id, practitioner_id)` etc. guarantee an appointment can't link a practitioner, service or customer from a different business. This needs the `UNIQUE (business_id, id)` constraints on the parents.
- **No double-booking in the database.** The `EXCLUDE ... gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed and no-show rows are excluded so they don't block slots. If you want buffers to block time, fold `buffer_minutes` into `ends_at` or use a separate blocked range.
- **`timestamptz` everywhere**, with the IANA timezone on `businesses`. Weekly availability uses local `time` values and is converted using that timezone, which handles DST correctly.
- **Price snapshot on the appointment.** Later edits to a service's price or duration don't rewrite history. `ends_at` is stored rather than derived for the same reason.
- **Money as integer cents** plus a currency code, so there are no float rounding errors.
- **`practitioner_services` join table** models many-to-many skills. `practitioner_availability` handles recurring hours; add a `practitioner_time_off` table (same shape, with timestamptz range) when you need holidays or exceptions.
- **Soft deletion/deactivation** (`deleted_at`, `active`) instead of hard deletes, so historical appointments keep valid references. Hence no `ON DELETE CASCADE` on the main entities.
- **`citext` emails** give case-insensitive uniqueness without lowercasing in application code.
- **Identity bigints** over UUIDs for compactness and index locality. Switch to UUIDs if IDs are exposed publicly and enumeration is a concern.
- **Deposits.** A service sets `deposit_cents` (0 = none), copied onto the appointment at booking like the price. A `payments` row records each charge attempt; the deposit is paid when a `succeeded` payment exists. Amounts can't exceed the price (`CHECK`), and payments carry the same composite business FKs.
- **Refunds in their own table.** Each refund references a payment, so partial and multiple refunds are possible and every one has its own provider id and timestamp. `payments.status` moves to `refunded` / `partially_refunded` as refunds succeed. Money rows are never deleted or edited in place beyond status.
- **Idempotency keys and provider ids are unique**, so retries and duplicate webhooks can't double-charge or double-refund.
- **Refund cap is not a constraint.** "Sum of succeeded/pending refunds ≤ payment amount" must be enforced in the app by locking the payment row (`SELECT ... FOR UPDATE`) before inserting a refund. A trigger can enforce it in the DB if you prefer.
- **Cancellation policy is app logic.** Cancelling an appointment doesn't auto-refund; the app decides full, partial or no refund (e.g. by notice period) and creates the refund row.
- **Tags.** `tags` holds each business's own labels (case-insensitive unique name, optional color). `customer_tags` is the join table. Composite FKs with `business_id` stop a customer from getting another business's tag. Deleting a tag or customer removes the links (cascade). Tagging other entities later means another join table of the same shape.
- **Not included yet** (add as needed): reminders/notifications, recurring appointments, a separate `users`/auth table (practitioners and customers can link to it later), multi-location businesses.
