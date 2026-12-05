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

-- ───────── practitioners ─────────
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                      -- target for composite FKs
  UNIQUE (business_id, email)
);

-- ───────── practitioners working hours (weekly recurring) ─────────
CREATE TABLE practitioner_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,                -- local to business timezone
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- ───────── time off / blocked time ─────────
CREATE TABLE practitioner_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  period       tstzrange   NOT NULL,
  reason       text,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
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
  deposit_cents    integer       NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- 0 = no deposit
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (deposit_cents <= price_cents)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  price_cents_override integer CHECK (price_cents_override >= 0),
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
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

-- ───────── customer tags (per-business vocabulary) ─────────
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL,
  color        text        CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (tag_id, customer_id);   -- "all customers with tag X"

-- ───────── appointments ─────────
CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id      bigint      NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        text        NOT NULL DEFAULT 'confirmed'
                CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),
  UNIQUE (business_id, id),

  -- tenant-safe FKs: every referenced row must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot be double-booked
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

-- ───────── payments (append-only ledger: charges and refunds) ─────────
CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  appointment_id     bigint      NOT NULL,
  kind               text        NOT NULL CHECK (kind IN ('deposit','balance','refund')),
  refund_of_id       bigint,                                -- set only when kind = 'refund'
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)     NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text        NOT NULL,                  -- e.g. 'stripe'
  provider_ref       text,                                  -- charge / refund id at the provider
  idempotency_key    text        NOT NULL,
  failure_reason     text,
  refund_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refund_of_id)   REFERENCES payments(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL))
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;

-- Per-appointment money summary (succeeded rows only)
CREATE VIEW appointment_balances AS
SELECT a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents                                                        AS deposit_due_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind <> 'refund'), 0)     AS paid_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind =  'refund'), 0)     AS refunded_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind <> 'refund'), 0)
         - COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind = 'refund'), 0)  AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.status = 'succeeded'
GROUP BY a.id;

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON practitioners (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period);
CREATE INDEX ON practitioner_time_off (business_id);
CREATE INDEX ON practitioner_services (business_id, service_id);
CREATE INDEX ON payments (business_id, created_at);

-- ───────── row-level security: enforce tenant isolation ─────────
-- The app sets the tenant per transaction:  SET LOCAL app.business_id = '42';
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','practitioner_time_off','services','practitioner_services',
    'customers','tags','customer_tags','appointments','payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING      (business_id = current_setting('app.business_id')::bigint)
      WITH CHECK (business_id = current_setting('app.business_id')::bigint)$p$, t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING      (id = current_setting('app.business_id')::bigint)
  WITH CHECK (id = current_setting('app.business_id')::bigint);

-- appointment_balances: security_invoker so the view obeys the caller's RLS
ALTER VIEW appointment_balances SET (security_invoker = true);
```

## Rationale

- **Multi-tenant by `business_id` on every table.** `businesses` is the tenant root (its `id` is the tenant key). Every other table carries `business_id`: practitioners, working hours, time off, services, practitioner_services, customers, tags, customer_tags, appointments and payments. Each parent has `UNIQUE (business_id, id)`, and every child references it with a composite foreign key `(business_id, x_id)`. The database rejects any row that links to another business's data, including a refund pointing at another business's payment.
- **Row-level security as the second layer.** Every table has a `tenant_isolation` policy keyed on `current_setting('app.business_id')`. The app sets it per transaction with `SET LOCAL`. `FORCE ROW LEVEL SECURITY` applies it to the table owner too. A forgotten `WHERE business_id = …` then returns nothing instead of leaking data. Run the app as a role without `BYPASSRLS` and not a superuser. Keep migrations and admin jobs on a separate role. If `app.business_id` is unset the policy raises an error, which fails safe. Use `current_setting('app.business_id', true)` if you prefer it to return no rows.
- **Cascade deletes stay inside a tenant.** The composite foreign keys on the child tables mean deleting a business cascades only through its own rows.
- **No double-booking in the DB.** The `EXCLUDE USING gist` constraint on `(practitioner_id, time range)` stops race conditions that app-level checks miss. It only applies to `pending` and `confirmed` rows, so cancelled slots are free again. The half-open range `[)` allows back-to-back appointments.
- **`timestamptz` for instants, `time` for working hours.** Appointments are stored as absolute instants. Weekly hours are local wall-clock times, interpreted in `businesses.timezone` so they stay correct across DST.
- **Price snapshot and stored `ends_at`.** `appointments.price_cents` freezes the price when booked, so later service edits don't change history. `ends_at` is stored rather than derived, so changing a service's duration doesn't move existing bookings.
- **Money as integer cents** plus a currency on the business, which avoids float rounding.
- **`practitioner_services` join table** is many-to-many, with an optional per-practitioner price override.
- **Customers are per-business**, which keeps tenant data isolated and simple. If you later want cross-business accounts, add a `users` table and a nullable `customers.user_id`.
- **Soft deactivation (`is_active`, `status`) instead of deletes** on practitioners, services and appointments, so history stays intact. Foreign keys from appointments have no cascade, so deleting a practitioner with bookings fails.
- **Text + CHECK instead of enums** for `status` and `role`. It is easier to migrate when values change.
- **`citext` emails** give case-insensitive uniqueness.
- **Payments are an append-only ledger.** A deposit, a balance payment and a refund are each a row in `payments`. A refund is its own row pointing at the original charge through `refund_of_id`, so partial and multiple refunds work and nothing is edited after the fact. A CHECK ties `kind = 'refund'` to `refund_of_id` being set.
- **Deposits.** `services.deposit_cents` is the default. The amount due is copied to `appointments.deposit_cents` at booking, like the price, so later edits don't change it. The app can hold an appointment as `pending` until a deposit payment succeeds.
- **Idempotency and provider IDs.** `(business_id, idempotency_key)` and `(provider, provider_ref)` are unique, so retries and duplicate webhooks can't double-charge or double-record.
- **Balances are derived.** The `appointment_balances` view computes paid, refunded and net from succeeded rows, so there is no stored total to drift out of sync.
- **Not enforced by a constraint:** that refunds don't exceed the original charge, and that a refund's appointment and currency match its parent. Cross-row rules like these need a trigger or a transactional check that locks the parent payment row. Do this before going live.
- **Refund policy lives in the app.** Whether a cancellation refunds the deposit, and when, is business logic. The schema only records what happened.
- **Tags are a per-business vocabulary plus a join table.** `tags` holds each business's own labels, unique by case-insensitive name. `customer_tags` links them to customers. Renaming or recoloring a tag is one row update.
- **Tenant-safe tagging.** `customer_tags` carries `business_id` and uses composite foreign keys to both `customers` and `tags`, so a customer can't be given another business's tag. The primary key `(customer_id, tag_id)` prevents duplicates, and the reverse index serves "customers with tag X". Deleting a tag or customer removes the links.
- **Left out for brevity:** reminders and notifications, recurring appointments, multi-location businesses and auth and users. If practitioners can log in, add a `users` table. Practitioners who work for several businesses would also need a membership table.
