# Bookings App: Postgres Schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;       -- case-insensitive email

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- businesses
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        text        NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),                            -- target for composite FKs
  UNIQUE (business_id, email)
);

-- practitioner weekly availability (local time in business timezone)
CREATE TABLE practitioner_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3)       NOT NULL DEFAULT 'USD',
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents)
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

-- customer tags (defined per business, applied many-to-many)
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL,
  color        text,                                   -- optional UI hint, e.g. '#ff8800'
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
  -- customer and tag must belong to the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (tag_id);                -- "all customers with tag X"

-- appointments
CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id      bigint      NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        appointment_status NOT NULL DEFAULT 'pending',
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer     NOT NULL DEFAULT 0,                 -- snapshot of required deposit
  currency      char(3)     NOT NULL,
  notes         text,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  UNIQUE (business_id, id),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents),

  -- tenant-consistent foreign keys
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);

-- payments: append-only ledger of money movements per appointment
CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint         NOT NULL,
  appointment_id     bigint         NOT NULL,
  kind               payment_kind   NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)        NOT NULL,
  refund_of_id       bigint,                                            -- set only for refunds
  refund_reason      text,
  provider           text           NOT NULL,                           -- e.g. 'stripe'
  provider_ref       text           NOT NULL,                           -- charge/refund id at the provider
  idempotency_key    text,
  failure_reason     text,
  created_at         timestamptz    NOT NULL DEFAULT now(),
  settled_at         timestamptz,

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),
  UNIQUE (business_id, idempotency_key),

  FOREIGN KEY (business_id, appointment_id)
    REFERENCES appointments(business_id, id),
  -- a refund must point at a payment on the same appointment
  FOREIGN KEY (appointment_id, refund_of_id)
    REFERENCES payments(appointment_id, id),
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL))
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;

-- Net paid per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_cents
                         ELSE p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id
GROUP BY a.business_id, a.id;
ALTER VIEW appointment_balances SET (security_invoker = true);  -- PG 15+; so RLS applies to the caller

CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);
CREATE INDEX ON practitioner_services (business_id, service_id);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
CREATE INDEX ON practitioners (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;

-- Row-level security: every request sets its tenant, e.g.
--   SET LOCAL app.business_id = '42';   (inside the transaction)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','services','practitioner_services','customers',
    'tags','customer_tags','appointments','payments'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'')::bigint)
         WITH CHECK (business_id = current_setting(''app.business_id'')::bigint)', t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id')::bigint);
```

## Rationale

- **Every table is scoped to a business.** `businesses` is the tenant root. Every other table, including the join tables `practitioner_working_hours`, `practitioner_services` and `customer_tags`, carries a `business_id` column. Parent tables expose `UNIQUE (business_id, id)`, and every child references them with composite FKs, so a row can never link to a parent in another business. The database enforces this, not just the app.
- **Row-level security as a second wall.** Each tenant table has a `tenant_isolation` policy keyed on `current_setting('app.business_id')`. The app sets it per transaction with `SET LOCAL`. `FORCE ROW LEVEL SECURITY` applies it to the table owner too. Superusers and roles with `BYPASSRLS` still skip it, so the app must connect as a normal role. Without the setting, queries error rather than leak, because `current_setting` fails when it's unset.
- **Connection pooling caveat.** `SET LOCAL` is transaction-scoped, so it works with transaction-mode poolers like PgBouncer. Plain `SET` does not, because the value would leak between tenants.
- **Tenant-first indexes.** Hot-path indexes lead with `business_id`, which matches both the RLS filter and typical queries.
- **Customers are per tenant, not global.** The same person booking at two businesses is two rows. Uniqueness on email and phone, tag names and so on is per business.
- **Cross-tenant jobs** (migrations, billing, support tooling) need a separate privileged role that bypasses RLS. Keep it out of the request path.
- **Business users and roles** (who may log in as a given business) aren't modeled. If you add a `users` table, it needs a `business_id` or a membership table too.
- **Double-booking prevented in the DB.** The `EXCLUDE USING gist` constraint on `(practitioner_id, time range)` is race-free, unlike app-level checks. It applies only to active statuses, so cancelled slots can be rebooked. It needs `btree_gist`.
- **`timestamptz` for instants, IANA timezone on the business.** Appointments are stored as absolute instants. Working hours are local `time` values interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price and currency snapshot on the appointment.** Later edits to a service's price don't rewrite history. `ends_at` is stored too (computed from `duration_minutes` at booking), which keeps the exclusion constraint simple and preserves history if durations change.
- **Money as integer cents.** This avoids float errors. Currency is stored alongside it.
- **Customers per business, not global.** This is simpler and avoids cross-tenant privacy issues. If you later want a shared customer identity or login, add a `users` table and link to it.
- **`citext` for emails.** Uniqueness is case-insensitive. Multiple NULL emails are allowed, since Postgres treats NULLs as distinct in unique constraints.
- **Soft deactivation (`is_active`) over deletes** for practitioners and services, so appointment history stays intact. FKs from appointments deliberately have no cascade.
- **Enum for status** is compact and validated. If statuses change often, swap for a lookup table.
- **Identity bigint keys** are simple and fast. Use UUIDs instead if IDs are exposed publicly.
- **Payments as an append-only ledger.** Each deposit, balance payment, and refund is its own row, and rows are never updated except to settle `status`. Net paid is derived (see `appointment_balances`), so there's no running total to drift out of sync.
- **Refunds are rows, not edits.** A refund has `kind = 'refund'` and a `refund_of_id` pointing at the original payment. A CHECK ties the two together, and a composite FK forces the refund onto the same appointment. Amounts are always positive, and `kind` gives the direction. Partial and multiple refunds work naturally.
- **Over-refunds aren't prevented by the schema.** Making sure refunds on a payment don't exceed its amount needs a trigger or a locked check (`SELECT ... FOR UPDATE` on the original payment) in the app. A plain CHECK can't see other rows.
- **Provider reconciliation and idempotency.** `UNIQUE (provider, provider_ref)` stops webhooks from double-recording an event. `idempotency_key` makes client retries safe. Card details are never stored, only provider references.
- **Deposit amount is snapshotted** from `services.deposit_cents` onto the appointment, like price, so later service edits don't change what a booked customer owes. A flat amount is used. If you want percentage deposits, compute it at booking time and store the result.
- **Cancellation policy isn't modeled.** Whether a deposit is refundable on cancel is decided in app logic, which then writes a refund row. Add a policy table if rules vary per business.
- **Tags are a per-business table plus a join table.** Each business defines its own tag vocabulary (`tags`), and `customer_tags` applies them many-to-many. Renaming or recoloring a tag is one row update, unlike free-text arrays on the customer. Names are unique per business and case-insensitive (`citext`), so "VIP" and "vip" can't coexist.
- **Tag and customer must share a business.** The join table carries `business_id` in both composite FKs, so the database rejects applying one business's tag to another business's customer. Deleting a tag or customer cleans up its links.
- **Only customers are taggable for now.** If you later want to tag appointments or practitioners too, add a parallel join table for each, or a `tag_applications` table with a type column (which loses real FKs).
- **Not included (add as needed):** time-off or blocked dates (`practitioner_time_off`), per-practitioner service price or duration overrides, multi-location, payouts and provider fees, tax, reminders, app users and roles, and an `updated_at` trigger.
