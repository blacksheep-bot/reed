# Bookings App – Postgres Schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;

-- Businesses (tenants)
CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        text        NOT NULL UNIQUE,
  timezone    text        NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

-- Practitioners
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  full_name    text        NOT NULL,
  email        citext      NOT NULL,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, email),
  UNIQUE (business_id, id)                              -- target for composite FKs
);

-- Services
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id),
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  deposit_cents    integer       NOT NULL DEFAULT 0,        -- 0 = no deposit required
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (deposit_cents BETWEEN 0 AND price_cents)
);

-- Which practitioners can perform which services (many-to-many)
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id     bigint NOT NULL,
  service_id   bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring working hours
CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint   NOT NULL,
  practitioner_id    bigint   NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint      NOT NULL,
  practitioner_id    bigint      NOT NULL,
  during      tstzrange   NOT NULL,
  reason      text,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- Customers (scoped per business)
CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, email),
  UNIQUE (business_id, id)
);

-- Tags (per business) and customer tagging (many-to-many)
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         citext      NOT NULL,                 -- case-insensitive: 'VIP' = 'vip'
  color        text,                                 -- optional UI hint, e.g. '#ff8800'
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),
  UNIQUE (business_id, id)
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

-- Appointments
CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text        NOT NULL DEFAULT 'booked'
               CHECK (status IN ('booked','confirmed','completed','cancelled','no_show')),
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),   -- snapshot at booking time
  currency     char(3)     NOT NULL,
  deposit_cents integer    NOT NULL DEFAULT 0,                  -- snapshot of deposit due
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (ends_at > starts_at),
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- a practitioner can't have two active overlapping appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('booked','confirmed'))
);

-- Payments: an append-only ledger of money movements per appointment.
-- Deposits/balance payments are charges; refunds are separate rows pointing at the charge.
CREATE TABLE payments (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id         bigint      NOT NULL,
  appointment_id      bigint      NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('deposit','balance','refund')),
  refunds_payment_id  bigint,                                   -- set only for refunds
  amount_cents        integer     NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency            char(3)     NOT NULL,
  status              text        NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','succeeded','failed')),
  provider            text        NOT NULL DEFAULT 'stripe',
  provider_payment_id text,                                     -- e.g. PaymentIntent / Refund id
  failure_reason      text,
  refund_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  UNIQUE (business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_payment_id)                        -- idempotency for webhooks
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL;

-- Net paid per appointment (succeeded charges minus succeeded refunds)
CREATE VIEW appointment_balances WITH (security_invoker = true) AS   -- PG15+: respects RLS of the caller
SELECT a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.status = 'succeeded'
                         THEN CASE WHEN p.kind = 'refund' THEN -p.amount_cents ELSE p.amount_cents END
                    END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id
GROUP BY a.id;

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON practitioners (business_id) WHERE is_active;
CREATE INDEX ON services (business_id) WHERE is_active;
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, during);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id);
CREATE INDEX ON practitioner_time_off (business_id);
CREATE INDEX ON payments (business_id, created_at);

-- Row-level security: the app sets the tenant per transaction/connection with
--   SELECT set_config('app.business_id', '<id>', true);
-- Every tenant table (all except businesses) gets the same policy.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['practitioners','services','practitioner_services','practitioner_working_hours',
    'practitioner_time_off','customers','tags','customer_tags','appointments','payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING      (business_id = current_setting('app.business_id')::bigint)
      WITH CHECK (business_id = current_setting('app.business_id')::bigint)$p$, t);
  END LOOP;
END $$;

-- The tenant root: a session can only see its own business row.
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING      (id = current_setting('app.business_id')::bigint)
  WITH CHECK (id = current_setting('app.business_id')::bigint);
```

## Rationale

- **Multi-tenancy via `business_id` on every table.** `businesses` is the tenant root; all other tables (including the child tables `practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `customer_tags` and `payments`) carry a non-null `business_id`. Composite FKs `(business_id, x_id)` make it impossible for any row to reference a row from a different business. That includes a refund pointing at another tenant's payment.
- **Isolation is enforced twice.** (1) Composite FKs guarantee referential integrity within a tenant. (2) Row-level security, with `FORCE` so even the table owner is subject to it, filters every query by `app.business_id`, so a missing `WHERE business_id = …` in app code can't leak data. Caveats: superusers and roles with `BYPASSRLS` ignore RLS, so the app should connect as a plain role. Set the variable with `set_config(..., true)` inside a transaction when using a connection pooler in transaction mode. If it's unset, `current_setting` errors, so queries fail closed.
- **Tenant-scoped uniqueness.** Emails, tag names and similar are unique per `(business_id, …)`, not globally. Practitioner email uniqueness is therefore per business. A person who works at two businesses has two practitioner rows, and a global login would need a separate `users` table.
- **Not covered by RLS:** the `UNIQUE (provider, provider_payment_id)` constraint is global on purpose, since provider IDs are globally unique. Also, the appointment overlap exclusion is keyed on `practitioner_id`, which already belongs to exactly one business.
- **No double booking in the database.** The `EXCLUDE USING gist` constraint on `(practitioner_id, tstzrange)` rejects overlapping active appointments even under concurrent requests, which app-level checks can't guarantee. Cancelled, completed and no-show rows are excluded so slots free up.
- **`timestamptz` everywhere**, with an IANA `timezone` on the business for display and for interpreting `practitioner_working_hours` (local `time` values). Store the instant, convert at the edges.
- **Money as integer cents + currency.** It avoids float errors. Appointments **snapshot** price and currency, so later edits to a service don't rewrite history. `ends_at` is also stored rather than derived, for the same reason (duration changes).
- **`practitioner_services` join table** models who can perform what; availability = working hours − time off − existing appointments.
- **Customers are per business**, not global accounts. This is simplest and keeps privacy boundaries clear. If you later want cross-business logins, add a `users` table and a nullable `customers.user_id`.
- **Text + CHECK instead of enums** for `status`/`role`: easier to change in migrations.
- **`citext`** for case-insensitive unique emails. Nullable customer email still allows multiple walk-ins without one (NULLs don't collide in unique indexes).
- **Soft-delete / `is_active`** on entities referenced by history (practitioners, services) rather than hard deletes, so past appointments stay intact.
- **Identity bigints** for PKs; swap to UUIDs if IDs are exposed publicly and you want them non-guessable.
- **Payments are a ledger, not a column.** Each charge or refund is its own row, so partial refunds, multiple refunds, and a deposit followed by a balance payment all work, and history is never overwritten. `amount_cents` is always positive; `kind` determines direction. A CHECK ties `refunds_payment_id` to `kind = 'refund'`.
- **Deposits are configured on the service and snapshotted on the appointment** (`deposit_cents`), like price, so changing a service's deposit doesn't alter existing bookings. Amount due = `deposit_cents` minus net paid.
- **Refund limits need a trigger or app check.** "Total succeeded refunds ≤ the original charge" can't be expressed as a plain constraint. Enforce it in a `BEFORE INSERT` trigger (locking the original payment row) or in the service layer inside a transaction. I haven't written this trigger.
- **Provider IDs are unique** `(provider, provider_payment_id)`, so retried webhooks are idempotent. Refunds start as `pending` and flip to `succeeded` or `failed` when the provider confirms.
- **Cancellation policy stays in app logic.** Whether a cancelled appointment's deposit is refunded or kept is a business rule. The schema just records what happened (a refund row or none).
- **Tags are per business** with a join table `customer_tags`. Composite `(business_id, …)` FKs mean a customer can't be given another business's tag. Tag names are unique per business and case-insensitive (`citext`). Deleting a tag or customer cleans up the links via `ON DELETE CASCADE`. The extra index on `(tag_id, customer_id)` serves the reverse lookup, since the primary key covers customer to tags.
- **Not included (add as needed):** locations/resources (rooms, chairs), recurring appointments, saved payment methods, disputes/chargebacks, tips and taxes, reminders/notifications, multi-service appointments (would need an `appointment_items` table), and an audit log.
