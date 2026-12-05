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

-- per-business tag vocabulary (e.g. 'VIP', 'allergy: latex')
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         citext      NOT NULL,
  color        text        CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
);

-- many-to-many: customers <-> tags (same business enforced by composite FKs)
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

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id bigint    NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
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
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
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
    'customers','tags','customer_tags','appointments','payments'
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

## Rationale

- **Multi-tenancy via `business_id` on every table.** `businesses` is the tenant root. Every other table carries `business_id NOT NULL`, and composite FKs `(business_id, x_id)` make it impossible to link rows across businesses (appointment to another tenant's practitioner, availability to another tenant's practitioner, and so on). `payments` gets its tenant through the appointment FK, and a refund FK keeps it on the same appointment.
- **Row-level security as a second layer.** Every tenant table has a `tenant_isolation` policy keyed on `app.business_id`, with `FORCE` so even the table owner is filtered. A missing setting makes queries error rather than leak. Migrations and admin jobs need a separate role with `BYPASSRLS`.
- **Uniqueness is per tenant** (practitioner and customer email, tag name). `payments (provider, provider_ref)` stays global because provider IDs are globally unique. Scope it by `business_id` if you use per-business provider accounts (e.g. Stripe Connect).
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
- **Tags are a per-business vocabulary plus a join table.** `tags` holds the names (unique per business, case-insensitive), and `customer_tags` links them to customers. Composite FKs stop a customer from getting another business's tag. Deleting a tag or customer removes the links. Renaming or recoloring a tag is one row update. "All customers with tag X" uses the `tag_id` index.
- **Soft delete only on businesses; `active` flags on practitioners and services.** Appointments keep referencing them, so no hard deletes and no orphaned history.
- **Not included (add as needed):** stored card or payment-method data (leave that to the provider), balance-due payments beyond the deposit, reminders and notifications, recurring appointments, multi-location, and practitioner login and auth.
