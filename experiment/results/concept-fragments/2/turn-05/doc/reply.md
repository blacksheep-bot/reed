# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) covering businesses, practitioners, services, customers and appointments. It also includes the two supporting tables you need for real availability: `practitioner_services` and `practitioner_working_hours`. Every table except `businesses` itself carries a `NOT NULL business_id`, and every foreign key between tenant tables is composite on `(business_id, id)`, so a row can never point at another tenant's data. Row-level security (last section) makes the database enforce the scoping too.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap constraint
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text        NOT NULL,
    slug        citext      NOT NULL UNIQUE,
    timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
    email       citext,
    phone       text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz
);

CREATE TABLE practitioners (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext      NOT NULL,
    phone        text,
    role         text        NOT NULL DEFAULT 'provider'
                 CHECK (role IN ('owner','admin','provider')),
    is_bookable  boolean     NOT NULL DEFAULT true,   -- shows up in the booking flow
    active       boolean     NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, id),                         -- target for composite FKs
    UNIQUE (business_id, email)
);

CREATE TABLE practitioner_working_hours (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid     NOT NULL,
    practitioner_id     uuid     NOT NULL,
    weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
    start_time   time     NOT NULL,
    end_time     time     NOT NULL,
    CHECK (end_time > start_time),
    FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday);
```

## Services and customers

```sql
CREATE TABLE services (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name             text        NOT NULL,
    description      text,
    duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
    buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
    price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
    currency         char(3)     NOT NULL DEFAULT 'USD',
    active           boolean     NOT NULL DEFAULT true,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
    business_id uuid NOT NULL,
    practitioner_id    uuid NOT NULL,
    service_id  uuid NOT NULL,
    PRIMARY KEY (practitioner_id, service_id),
    FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
    FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext,
    phone        text,
    notes        text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, id),
    UNIQUE (business_id, email),
    CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
```

## Customer tags

Tags are defined per business and attached to customers through a join table. Each business has its own tag vocabulary (for example `VIP`, `allergy`, `prefers-mornings`).

```sql
CREATE TABLE tags (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         citext      NOT NULL,                 -- case-insensitive: 'vip' = 'VIP'
    color        text        CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, id),
    UNIQUE (business_id, name)
);

CREATE TABLE customer_tags (
    business_id  uuid        NOT NULL,
    customer_id  uuid        NOT NULL,
    tag_id       uuid        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (customer_id, tag_id),
    FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
    FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id, customer_id);   -- "all customers with tag X"
```

Customers with a given tag:

```sql
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t           ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name = 'VIP';
```

## Appointments

```sql
CREATE TABLE appointments (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL,
    practitioner_id     uuid        NOT NULL,
    service_id   uuid        NOT NULL,
    customer_id  uuid        NOT NULL,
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

    UNIQUE (business_id, id),                         -- target for composite FKs (payments)

    FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
    FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
    FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

    -- No double-booking: one practitioner cannot have overlapping live appointments
    EXCLUDE USING gist (
        practitioner_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (status IN ('pending','confirmed'))
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON appointments (practitioner_id, starts_at);
```

## Payments: deposits and refunds

Two tables. `payments` records money taken from a customer (a deposit or a final balance). `refunds` records money returned against a specific payment. Both are append-only ledgers: you never edit an amount, you add a row.

```sql
-- Deposit required per service (0 = none). Add to services:
ALTER TABLE services
    ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
        CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    appointment_id uuid       NOT NULL,
    kind          text        NOT NULL DEFAULT 'deposit'
                  CHECK (kind IN ('deposit','balance','full')),
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed','cancelled')),
    provider      text        NOT NULL,                 -- e.g. 'stripe'
    provider_ref  text,                                 -- e.g. PaymentIntent / charge id
    failure_reason text,
    paid_at       timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, id),
    UNIQUE (provider, provider_ref),                    -- idempotency for webhooks
    FOREIGN KEY (business_id, appointment_id)
        REFERENCES appointments(business_id, id)
);
CREATE INDEX ON payments (appointment_id);

CREATE TABLE refunds (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    payment_id    uuid        NOT NULL,
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed')),
    reason        text,                                 -- e.g. 'customer_cancelled'
    provider_ref  text,
    refunded_by   uuid,                                 -- null if automatic
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider_ref),
    FOREIGN KEY (business_id, payment_id)
        REFERENCES payments(business_id, id),
    FOREIGN KEY (business_id, refunded_by)              -- skipped when refunded_by is null
        REFERENCES practitioners(business_id, id)
);
CREATE INDEX ON refunds (payment_id);
```

Rules to enforce in application code, inside a transaction that locks the payment row (`SELECT ... FOR UPDATE`):

- A refund may only be created against a `succeeded` payment.
- Sum of non-failed refunds for a payment must not exceed the payment's `amount_cents`. This is a cross-row rule, so a plain `CHECK` can't express it.
- Refund currency must equal the payment currency.

Net paid for an appointment:

```sql
SELECT a.id,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.status = 'succeeded'), 0)
     - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
                 JOIN payments p2 ON p2.id = r.payment_id
                 WHERE p2.appointment_id = a.id AND r.status <> 'failed'), 0) AS net_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
WHERE a.business_id = $1
GROUP BY a.id;
```

## Rationale

- **UUID primary keys.** They are safe to expose in URLs and easy to merge across tenants. Use `bigint identity` instead if you prefer smaller indexes.
- **`timestamptz` everywhere, plus `businesses.timezone`.** Instants are stored in UTC. The business's IANA timezone is used to render times and to interpret `practitioner_working_hours`, which are local wall-clock times. That keeps DST correct.
- **Tenant isolation through composite FKs.** `UNIQUE (business_id, id)` on practitioners, services and customers lets child rows reference `(business_id, x_id)`. An appointment therefore cannot link a practitioner from one business to a customer from another. This holds for every child table, including `practitioner_working_hours`, `practitioner_services`, `customer_tags`, `payments` and `refunds` (including `refunds.refunded_by`). It also makes row-level security on `business_id` straightforward.
- **Global uniqueness on provider references.** `UNIQUE (provider, provider_ref)` on payments and `UNIQUE (provider_ref)` on refunds stay global on purpose. A webhook arrives before you know the tenant, and the provider's ids are already globally unique. The row's `business_id` is then read from the matching record.
- **Double-booking prevented in the database.** The `EXCLUDE USING gist` constraint with `tstzrange` rejects overlapping `pending` or `confirmed` appointments for the same practitioner, even under concurrent inserts. Cancelled and no-show rows don't block the slot. The `[)` range lets back-to-back appointments touch.
- **Snapshot price and currency on the appointment.** Changing a service's price later does not rewrite history. `ends_at` is stored rather than derived from `duration_minutes`, for the same reason.
- **`practitioner_services` join table.** It models who can perform what, which the availability query needs.
- **Customers are per business.** The same person at two businesses is two rows. This avoids cross-tenant data leakage and simplifies privacy and deletion requests. Email is unique per business and nullable, with a check that either email or phone is present.
- **`text` plus `CHECK` for enums.** This is easier to migrate than native `ENUM` types.
- **Soft delete and deactivation.** `deleted_at` on businesses and `active` flags on practitioners and services keep historical appointments valid. Appointment FKs deliberately have no cascade, so you can't accidentally delete history.
- **Not included (add when needed):** practitioners time off, recurring appointments, notifications, and multi-service appointments (an `appointment_items` table). `practitioner_working_hours` already supports split shifts through multiple rows per day.
- **Payments are a ledger.** `payments` and `refunds` are insert-only; amounts are never edited, so history and reconciliation stay intact. `UNIQUE (provider, provider_ref)` makes payment-provider webhooks idempotent. Deposit amount lives on the service (`deposit_cents`); the amount actually charged is stored on the payment. Refunds point at a payment, which allows partial and multiple refunds. Whether a cancellation earns a refund is a policy decision for application code.
- **Tags are per business and link through a join table.** `tags` is unique on `(business_id, name)` with `citext`, so `VIP` and `vip` can't both exist. `customer_tags` uses composite FKs, so a customer can't get another tenant's tag. Deleting a tag or customer removes only the link rows. Tags are on customers only for now. If you want them on appointments or services too, add a join table per entity, or a single polymorphic one if you accept losing FK enforcement.

## Row-level security

The composite FKs stop cross-tenant links. RLS stops cross-tenant reads and writes. The application sets the tenant once per transaction, and every policy compares `business_id` to it.

```sql
-- Per request / transaction, after authenticating the user:
--   SELECT set_config('app.business_id', '<uuid>', true);   -- true = transaction-local

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','services','practitioner_services','customers',
    'tags','customer_tags','appointments','payments','refunds'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'', true)::uuid)
         WITH CHECK (business_id = current_setting(''app.business_id'', true)::uuid)', t);
  END LOOP;
END $$;

-- businesses is the tenant row itself, so it is scoped by id
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id', true)::uuid);
```

- If `app.business_id` is unset, `current_setting(..., true)` returns null, the comparison is null, and no rows are visible. It fails closed.
- The app must connect as a role that is not a superuser and does not have `BYPASSRLS`. Superusers and roles with `BYPASSRLS` skip every policy. `FORCE` also applies the policies to the table owner.
- Pre-tenant paths need a separate privileged role or a `SECURITY DEFINER` function. Examples are looking up a business by `slug` on a public booking page, or resolving a payment webhook by `provider_ref`.
