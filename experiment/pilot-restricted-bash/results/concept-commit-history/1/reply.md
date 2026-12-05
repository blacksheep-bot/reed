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

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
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
  deposit_cents   integer     NOT NULL DEFAULT 0,  -- 0 = no deposit required
  currency        char(3)     NOT NULL DEFAULT 'USD',
  active          boolean     NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id      bigint NOT NULL,
  practitioner_id  bigint NOT NULL,
  service_id       bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id)
);

-- recurring weekly working hours (local time in the business timezone)
CREATE TABLE practitioner_availability (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint   NOT NULL,
  practitioner_id  bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- time off / one-off blocks
CREATE TABLE practitioner_time_off (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint    NOT NULL,
  practitioner_id  bigint    NOT NULL,
  during           tstzrange NOT NULL,
  reason           text,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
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

-- recurrence rule; occurrences are materialized as appointments rows
CREATE TABLE appointment_series (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  customer_id      bigint      NOT NULL,
  first_date       date        NOT NULL,   -- local date of first occurrence (business timezone)
  start_time       time        NOT NULL,   -- local wall-clock time
  frequency        text        NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_n       integer     NOT NULL DEFAULT 1 CHECK (interval_n > 0),  -- every N days/weeks/months
  by_weekday       smallint[],             -- weekly only, 0 = Sunday; NULL = weekday of first_date
  until_date       date,                   -- end by date...
  max_count        integer     CHECK (max_count > 0),  -- ...or after N occurrences, or open-ended
  generated_through date,                  -- horizon: occurrences exist up to this local date
  cancelled_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (until_date IS NULL OR max_count IS NULL),
  CHECK (until_date IS NULL OR until_date >= first_date),
  CHECK (by_weekday IS NULL OR frequency = 'weekly'),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id)
);

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id bigint    NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  series_id     bigint,                  -- NULL = one-off appointment
  original_starts_at timestamptz,        -- slot the rule generated; stays put if this one is moved
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        text        NOT NULL DEFAULT 'confirmed'
                CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer     NOT NULL DEFAULT 0,                 -- snapshot at booking time
  currency      char(3)     NOT NULL,
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  CHECK ((series_id IS NULL) = (original_starts_at IS NULL)),
  UNIQUE (business_id, id),
  UNIQUE (series_id, original_starts_at),  -- generating occurrences is idempotent
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

-- append-only ledger: a deposit is a row, a refund is another row pointing at it
CREATE TABLE payments (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint      NOT NULL,
  appointment_id bigint      NOT NULL,
  kind           text        NOT NULL CHECK (kind IN ('deposit','refund')),
  refund_of      bigint,                                  -- the deposit being refunded
  amount_cents   integer     NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives the sign
  currency       char(3)     NOT NULL,
  status         text        NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','succeeded','failed')),
  provider       text        NOT NULL,                    -- e.g. 'stripe'
  provider_ref   text,                                    -- charge / refund id from the provider
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),                        -- idempotency for webhooks
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  -- a refund must target a payment on the same appointment
  FOREIGN KEY (appointment_id, refund_of)   REFERENCES payments(appointment_id, id),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refund_of) WHERE refund_of IS NOT NULL;
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at);
CREATE INDEX ON appointments (practitioner_id, starts_at);
CREATE INDEX ON appointments (series_id) WHERE series_id IS NOT NULL;
CREATE INDEX ON practitioner_services (business_id, service_id, practitioner_id);
CREATE INDEX ON appointment_series (business_id, practitioner_id);
CREATE INDEX ON appointment_series (generated_through) WHERE cancelled_at IS NULL;
CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON practitioner_availability (business_id, practitioner_id);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, during);
CREATE INDEX ON practitioner_time_off (business_id);

-- Row-level security: the app sets the tenant once per connection/transaction:
--   SET LOCAL app.business_id = '42';
-- Use a non-owner role for the app (owners bypass RLS unless FORCE is set).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','services','practitioner_services','practitioner_availability','practitioner_time_off',
    'customers','appointment_series','appointments','payments'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'')::bigint)
         WITH CHECK (business_id = current_setting(''app.business_id'')::bigint)', t);
  END LOOP;
END $$;
```

## Indexes

Indexes lead with `business_id` where the query is tenant-scoped, since every query carries a tenant filter (see RLS). Each row below is a main query pattern and what serves it.

| Query pattern | Index |
|---|---|
| Public booking page lookup by slug | `businesses (slug)` unique |
| Business calendar: appointments in a date range | `appointments (business_id, starts_at)` |
| One practitioner's calendar / upcoming list | `appointments (practitioner_id, starts_at)` |
| Conflict check when booking (overlap) | the `EXCLUDE USING gist` constraint's own index on `(practitioner_id, tstzrange)`, partial on pending/confirmed |
| Customer history and "next appointment" | `appointments (business_id, customer_id, starts_at)` |
| Customer lookup by email (login, dedupe, search) | `customers (business_id, email)` unique |
| Practitioner lookup by email | `practitioners (business_id, email)` unique |
| List active practitioners / services for a business | `practitioners (business_id)`, `services (business_id)` |
| Who can perform service X | `practitioner_services (business_id, service_id, practitioner_id)` |
| What can practitioner Y perform | `practitioner_services` primary key `(practitioner_id, service_id)` |
| Slot search, step 1: working hours | `practitioner_availability (business_id, practitioner_id)` |
| Slot search, step 2: subtract time off | `practitioner_time_off USING gist (practitioner_id, during)` |
| Occurrences of a series (edit, cancel future) | `appointments (series_id) WHERE series_id IS NOT NULL` |
| Generator is idempotent per occurrence | `appointments (series_id, original_starts_at)` unique |
| Generator job: series needing a longer horizon | `appointment_series (generated_through) WHERE cancelled_at IS NULL` |
| Series for a practitioner | `appointment_series (business_id, practitioner_id)` |
| Payments for an appointment | `payments (business_id, appointment_id)` |
| Refunds against a deposit (over-refund check) | `payments (refund_of) WHERE refund_of IS NOT NULL` |
| Webhook lookup by provider reference | `payments (provider, provider_ref)` unique |

Notes:
- **Slot search** is the hot path: working hours minus time off minus existing appointments. Steps 1 and 2 hit small per-practitioner indexes. Step 3 uses `appointments (practitioner_id, starts_at)`, which covers all statuses. The exclusion index only covers pending/confirmed.
- **Partial indexes** (`series_id`, `refund_of`, `generated_through`) skip the rows most queries never touch, so they stay small.
- **Not indexed on purpose:** `status` alone (low selectivity; filter after the range scan), and foreign keys like `appointments.service_id` (add one if you report by service over large ranges).
- Check real plans with `EXPLAIN` once there's data. The SQL hasn't been run.

## Rationale

- **Multi-tenancy via `business_id` on every table.** `businesses` is the tenant root. Every other table carries `business_id NOT NULL`, and composite FKs `(business_id, x_id)` make it impossible to link rows across businesses (appointment to another tenant's practitioner, availability to another tenant's practitioner, and so on). `payments` gets its tenant through the appointment FK, and a refund FK keeps it on the same appointment.
- **Row-level security as a second layer.** Every tenant table has a `tenant_isolation` policy keyed on `app.business_id`, with `FORCE` so even the table owner is filtered. A missing setting makes queries error rather than leak. Migrations and admin jobs need a separate role with `BYPASSRLS`.
- **Uniqueness is per tenant** (practitioner and customer email). `payments (provider, provider_ref)` stays global because provider IDs are globally unique. Scope it by `business_id` if you use per-business provider accounts (e.g. Stripe Connect).
- **Double-booking prevented by the database.** The `EXCLUDE ... gist` constraint on `(practitioner_id, tstzrange)` is race-free, unlike an app-level check. It only applies to `pending`/`confirmed`, so cancelled slots free up. Add buffer time to `ends_at` if you want it enforced.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly availability is local wall-clock time, interpreted in `businesses.timezone`, which keeps it correct across DST.
- **Price and currency snapshotted on the appointment.** Later edits to a service don't rewrite history. Money is integer cents.
- **Customers are per business.** The same person at two businesses is two rows. This avoids cross-tenant data leakage. If you want a global identity or login later, add a `users` table and link to it.
- **`practitioner_services` join table** models who can do what. Availability and time off are separate tables so slot search is "working hours minus time off minus existing appointments".
- **Text plus CHECK instead of enums** for `status` and `role`. It's easier to migrate. `citext` makes emails case-insensitive.
- **Payments are a ledger, not a status flag.** A deposit and a refund are separate rows, never updated or deleted. `amount_cents` is always positive and `kind` gives the direction. Net paid is `sum(deposit) - sum(refund)` over `status = 'succeeded'`. Partial refunds work, and each refund links to its deposit through `refund_of`.
- **Deposit amount is set per service and snapshotted on the appointment**, like price. The `CHECK` keeps it between 0 and the price.
- **Webhook-safe.** `UNIQUE (provider, provider_ref)` makes provider callbacks idempotent. A refund can only reference a payment on the same appointment, and the composite FK enforces that.
- **Over-refunding is not a plain constraint.** Total refunds on a deposit must not exceed it. Enforce this in the app by locking the deposit row (`SELECT ... FOR UPDATE`) before inserting a refund, or with a trigger.
- **Soft delete only on businesses; `active` flags on practitioners and services.** Appointments keep referencing them, so no hard deletes and no orphaned history.
- **Recurring appointments: a rule plus materialized occurrences.** `appointment_series` holds the rule (daily/weekly/monthly, every N, optional weekday list, end by date or count, or open-ended). A job or the app expands it into ordinary `appointments` rows up to `generated_through`, and extends the horizon periodically. Because occurrences are real rows, the double-booking exclusion, payments, cancellation and reporting all work unchanged, and a clash on one date fails just that occurrence.
- **Local time for the rule.** `first_date` and `start_time` are wall-clock in the business timezone, so a 09:00 weekly slot stays at 09:00 across DST. The generator converts each occurrence to `timestamptz`.
- **Editing one occurrence vs. the series.** Moving or cancelling one occurrence edits just that row. `original_starts_at` keeps the rule's slot, and `UNIQUE (series_id, original_starts_at)` stops the generator recreating it. Cancelling the series sets `cancelled_at` and cancels future occurrences. "This and following" edits end the old series with `until_date` and start a new one.
- **Not included (add as needed):** stored card or payment-method data (leave that to the provider), balance-due payments beyond the deposit, reminders and notifications, multi-location, and practitioner login and auth.

## Changelog

- **Initial schema:** businesses, practitioners, services, customers, appointments, plus practitioner services, availability and time off, and a double-booking constraint.
- **Payments:** `payments` ledger for deposits and refunds; per-service deposit snapshotted on appointments.
- **Tagging (added, then dropped):** customer tags were added, then removed at your request. They are not in the design.
- **Multi-tenant:** `business_id` on every table, composite FKs, tenant-leading indexes, row-level security.
- **Rename:** staff became practitioners everywhere.
- **Soft deletes and audit log:** requested but never applied. Only `businesses` is soft-deleted; there is no audit log.
- **Recurring appointments:** `appointment_series` plus materialized occurrences.
- **Indexes:** query-pattern table, plus two new indexes.
