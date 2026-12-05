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

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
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
  deposit_cents    integer     NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),
  currency         char(3)     NOT NULL DEFAULT 'USD',
  active           boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id bigint NOT NULL,
  practitioner_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Weekly recurring working hours (local time in business timezone)
CREATE TABLE practitioner_availability (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id     bigint   NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint    NOT NULL,
  practitioner_id     bigint    NOT NULL,
  during       tstzrange NOT NULL,
  reason       text,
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
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, email)
);

-- Per-business tag vocabulary (e.g. 'VIP', 'allergy: latex')
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id),
  name         citext      NOT NULL,
  color        text,                                  -- optional UI hint, e.g. '#ff8800'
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

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id     bigint      NOT NULL,
  service_id   bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text        NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer    NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                       -- target for payments' composite FK
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'))
);

-- Money ledger: charges and refunds are separate, append-only rows.
-- amount_cents is always positive; `kind` gives the direction.
CREATE TABLE payments (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id         bigint      NOT NULL,
  appointment_id      bigint      NOT NULL,
  customer_id         bigint      NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('deposit','balance','refund')),
  refund_of_id        bigint,                                -- set only when kind = 'refund'
  amount_cents        integer     NOT NULL CHECK (amount_cents > 0),
  currency            char(3)     NOT NULL,
  status              text        NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','succeeded','failed','cancelled')),
  method              text,                                  -- 'card', 'cash', ...
  provider            text,                                  -- e.g. 'stripe'
  provider_payment_id text,                                  -- PaymentIntent / charge / refund id
  failure_reason      text,
  idempotency_key     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, refund_of_id)   REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL)),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;

CREATE INDEX ON practitioners (business_id);
CREATE INDEX ON services (business_id);
CREATE INDEX ON practitioner_availability (business_id, practitioner_id, weekday);
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, during);
CREATE INDEX ON practitioner_time_off (business_id);
CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON payments (business_id);
```

### Tenant isolation (row-level security)

Foreign keys stop cross-tenant *links*. RLS stops cross-tenant *reads and writes*, even if a query forgets its `WHERE business_id = …`.

```sql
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

-- the tenant table itself is keyed on id
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id')::bigint);

-- per request / transaction, after authenticating the user:
--   SELECT set_config('app.business_id', '42', true);   -- true = transaction-local
```

The app must connect as a role that is **not** the table owner and does not have `BYPASSRLS`. Use a separate admin role for migrations and for signing up new businesses, since `INSERT` into `businesses` is blocked by the policy above.

## Rationale

- **Multi-tenancy via `business_id`, enforced in two layers.** `businesses` is the tenant root. Every other table carries a `NOT NULL business_id`, including the child tables (`practitioner_availability`, `practitioner_time_off`, `customer_tags`, `practitioner_services`). (1) Composite FKs `(business_id, x_id)` make it impossible to link rows across businesses: an appointment can't point at another business's practitioner, service, or customer, and a refund can't point at another business's payment. (2) Row-level security filters every query to the current business, taken from the transaction-local setting `app.business_id`. Unique constraints that should be per-tenant (email, tag name, idempotency key) are scoped to `business_id`.
- **Deliberately global:** `UNIQUE (provider, provider_payment_id)`, because provider IDs are globally unique and webhooks need to find the row. `businesses.slug` is also global, since it's the public URL.
- **No double-booking at the DB level.** The `EXCLUDE USING gist` constraint on `(practitioner_id, tstzrange)` rejects overlapping active appointments even under concurrent inserts. Cancelled, completed, and no-show rows are excluded so slots can be rebooked. This needs `btree_gist`.
- **`timestamptz` everywhere**, with the business's IANA `timezone` stored on `businesses`. Weekly availability uses local `time` and is interpreted in that zone, so DST works correctly.
- **Money as integer cents** plus a currency code. The appointment copies price and currency from the service at booking time, so later price changes don't rewrite history. `ends_at` is likewise stored, not derived, for the same reason.
- **`practitioner_services` join table** models who can do what. Availability and time-off are separate tables, so slot search = availability − time off − existing appointments.
- **Customers are per business**, with unique `(business_id, email)`. Postgres treats NULLs as distinct, so customers without email are fine. If you want a global login identity later, add a `users` table and link to it.
- **Status as `text` + CHECK** rather than a native enum, because it's easier to change. Soft-delete (`deleted_at`) is on businesses only. Elsewhere use `active` flags, and don't cascade deletes onto appointments, which preserves history.
- **Payments are an append-only ledger.** A deposit, a balance payment, and a refund are each their own row, with a positive amount and a `kind`. Nothing is edited into a negative or overwritten, so you keep a full audit trail. A partial refund is just a refund row smaller than the original, and multiple refunds per payment are allowed.
- **Deposit amount is snapshotted** onto the appointment from `services.deposit_cents`, like price. Amount paid = `sum(succeeded deposit/balance) − sum(succeeded refund)`. Only `succeeded` rows count, so failed or pending attempts stay visible without affecting balances.
- **Refund integrity.** The CHECK ties `refund_of_id` to `kind = 'refund'`, and the composite FK keeps the refund in the same business as the original. **Not enforced by the schema:** that refunds don't exceed the original payment, and that the refund's appointment matches the original's. Enforce that in the app under a row lock on the original payment (`SELECT … FOR UPDATE`), or with a trigger.
- **Idempotency and provider IDs.** `UNIQUE (provider, provider_payment_id)` makes webhook replays harmless. `idempotency_key` prevents double-charging on client retries. Both allow NULLs, which suits cash payments.
- **Card data is never stored**, only the provider's reference IDs. Cancellation policy (whether the deposit is refunded) lives in app logic. It writes a refund row when appropriate.
- **Tags are a per-business vocabulary plus a join table**, rather than a `text[]` on customers. Renaming or recoloring a tag is one row update, names stay consistent (case-insensitive unique via `citext`), and "all customers with tag X" is an indexed lookup. The composite FKs again prevent a customer from getting another business's tag. Deleting a tag or customer cascades only to the join rows. If you later want tags on other entities (appointments, practitioners), add a sibling join table such as `appointment_tags` that reuses `tags`.
- **Not included (add as needed):** `updated_at` triggers, payouts/fees reconciliation, reminders/notifications, recurring appointments, multi-location, and a `users` auth table.
