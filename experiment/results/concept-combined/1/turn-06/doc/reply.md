# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, practitioners, services, customers and appointments. Two small join tables (`practitioner_services`, `practitioner_hours`) are added because appointments need them to be useful, a `payments` ledger covers deposits and refunds, and `tags` let each business label its customers. Every table supports soft deletes (`deleted_at`), and an `audit_log` records every change.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  slug        citext      NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/London'
  email       citext,
  phone       text,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                       -- NULL = live row
);

CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                           -- target for composite FKs
);

CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;
```

## services, customers and join tables

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- 0 = no deposit required
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents <= price_cents)
);

CREATE TABLE customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text        NOT NULL,
  email       citext,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- weekly recurring availability, in the business's local time
CREATE TABLE practitioner_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid     NOT NULL,
  practitioner_id    uuid     NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_hours_practitioner_idx ON practitioner_hours (business_id, practitioner_id, weekday);
```

## customer tags

Each business defines its own tags (for example "VIP" or "allergy: latex") and attaches any number of them to a customer.

```sql
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext      NOT NULL,          -- case-insensitive: 'VIP' = 'vip'
  color       text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),  -- optional UI hint
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)                   -- target for composite FK
);

CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  business_id uuid        NOT NULL,
  customer_id uuid        NOT NULL,
  tag_id      uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X"
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Usage: insert into `tags` once per label, then tag a customer with `INSERT INTO customer_tags (business_id, customer_id, tag_id) ...`. Re-tagging is idempotent, and also restores a removed tag: `ON CONFLICT (customer_id, tag_id) DO UPDATE SET deleted_at = NULL`. Soft-deleting a tag does not remove it from customers' `customer_tags` rows, so join through `tags` and filter `tags.deleted_at IS NULL` (see soft deletes below).

## appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL,
  practitioner_id     uuid        NOT NULL,
  service_id   uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer    NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),

  UNIQUE (business_id, id),   -- target for payments' composite FK

  -- every reference must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_service_idx        ON appointments (service_id);
```

## payments (deposits and refunds)

A service can require a deposit (`services.deposit_cents`), copied onto the appointment at booking time like the price. Each money movement is one row in `payments`.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'charge', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid           NOT NULL,
  appointment_id uuid           NOT NULL,
  kind           payment_kind   NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind sets direction
  currency       char(3)        NOT NULL,
  refund_of      uuid,          -- set only on refunds: the payment being reversed
  reason         text,
  provider       text,          -- e.g. 'stripe'
  provider_ref   text,          -- provider's charge/refund id
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  deleted_at     timestamptz,

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  -- a refund must belong to the same appointment as the payment it reverses
  FOREIGN KEY (appointment_id, refund_of)   REFERENCES payments(appointment_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- refunds can't exceed the original payment (a CHECK can't see other rows)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig     payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;  -- serialises concurrent refunds

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' OR orig.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'can only refund a succeeded deposit or charge';
  END IF;
  IF orig.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund currency must match the original payment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed original payment (%)',
      refunded + NEW.amount_cents, orig.amount_cents;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- net money held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
                    AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.business_id, a.id;
```

Typical flow: create a `deposit` row as `pending`, flip it to `succeeded` from the provider webhook, and on cancellation insert a `refund` row with `refund_of` set to the deposit. Whether a cancellation refunds the deposit (for example, only if cancelled more than 24 hours ahead) is a business rule for app code, not the schema.

## soft deletes and the audit log

**Soft deletes.** Every table above has a nullable `deleted_at timestamptz`. `NULL` means live; a timestamp means deleted. To delete, `UPDATE ... SET deleted_at = now()`; to restore, set it back to `NULL`. Unique rules that should only apply to live rows (`businesses.slug`, practitioner and customer emails, tag names) are partial unique indexes `WHERE deleted_at IS NULL`, so a deleted customer's email can be reused. The double-booking constraint and `appointment_balances` also ignore deleted rows.

**Audit log.** One append-only table records every insert, update, soft delete, restore and hard delete on every table, written by triggers so no code path can skip it.

```sql
CREATE TYPE audit_action AS ENUM ('insert', 'update', 'soft_delete', 'restore', 'delete');

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz  NOT NULL DEFAULT now(),
  business_id uuid,          -- deliberately no FK: history must outlive a purged business
  table_name  text         NOT NULL,
  row_id      uuid,          -- NULL for join tables (no id column); use old_data/new_data
  action      audit_action NOT NULL,
  actor       text,          -- who did it, from the app.actor setting
  old_data    jsonb,         -- full row before (NULL on insert)
  new_data    jsonb          -- full row after  (NULL on hard delete)
);

CREATE INDEX audit_log_business_time_idx ON audit_log (business_id, occurred_at DESC);
CREATE INDEX audit_log_row_idx           ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r   jsonb := COALESCE(n, o);
  act audit_action;
BEGIN
  IF    TG_OP = 'INSERT' THEN act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN act := 'delete';
  ELSIF o = n THEN RETURN NULL;                                   -- no-op update, nothing to log
  ELSIF o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
  ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN act := 'restore';
  ELSE  act := 'update';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor, old_data, new_data)
  VALUES (
    COALESCE((r->>'business_id')::uuid,
             CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    (r->>'id')::uuid,
    act,
    current_setting('app.actor', true),
    o, n);
  RETURN NULL;
END $$;

-- hard deletes are blocked unless a purge job opts in for its own transaction
CREATE FUNCTION forbid_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses', 'practitioners', 'services', 'customers',
                           'practitioner_services', 'practitioner_hours',
                           'tags', 'customer_tags', 'appointments', 'payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION forbid_hard_delete()', t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- the log itself can't be edited, deleted from or truncated
CREATE FUNCTION audit_log_readonly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;

CREATE TRIGGER audit_log_no_change   BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW       EXECUTE FUNCTION audit_log_readonly();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_readonly();
```

Usage: set the actor once per transaction, then change data as normal.

```sql
BEGIN;
SELECT set_config('app.actor', 'user:42', true);   -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE business_id = $1 AND id = $2;   -- soft delete
-- UPDATE customers SET deleted_at = NULL ...                                  -- restore
COMMIT;

-- history of one customer
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```

Things to know:

- **Soft delete does not cascade.** `ON DELETE CASCADE` only fires on a real `DELETE`, so soft-deleting a customer leaves their appointments and tags live. The app decides what to hide or also soft-delete, and queries must filter `deleted_at IS NULL` on each table they read (a view per table is an easy way to enforce this).
- **Foreign keys still point at deleted rows.** That is intended, so history stays intact, but nothing stops a new appointment being booked for a soft-deleted customer or practitioner. Check that in app code.
- **Hard deletes are blocked.** To purge for real (for example a data-erasure request), run `SET LOCAL app.allow_hard_delete = 'on'` in the purge transaction. The purge is still audited as `delete`.
- **The audit log holds copies of personal data** (customer names, emails, phones). A real erasure request needs a plan for `audit_log` too, which the append-only trigger deliberately makes awkward. Revoke `UPDATE`, `DELETE` and `TRUNCATE` on it from the app role, since the trigger can be dropped by the table owner.
- **Writes get slower.** Each change to a row also inserts an `audit_log` row holding the full old and new row.

## Rationale

- **Tenancy via `business_id` on every table.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including the join tables (`practitioner_services`, `practitioner_hours`, `customer_tags`) and the `appointment_balances` view. Composite FKs `(business_id, x_id)` make it impossible for a row to link to a practitioner, service, customer, tag or appointment from a different business. `payments.refund_of` is covered transitively: it must share an `appointment_id`, and that appointment is already tied to one business. Always filter by `business_id` in queries. The schema guarantees consistency, not read isolation; for that, add row-level security keyed on `business_id`.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(practitioner_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `practitioner_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **`is_active` and `deleted_at` are different things.** `is_active` hides a practitioner or service from new bookings but keeps it visible; `deleted_at` means removed. Either way history keeps its references, and appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Payments are an append-only ledger.** Deposits, balance charges and refunds are separate rows in `payments`. A refund is a row pointing at the payment it reverses, so history is not edited and partial or multiple refunds work. Soft-deleting a payment row hides it from balances and refund checks, so use it for mistaken entries only; to reverse real money, insert a refund. Amounts are always positive; `kind` gives the direction.
- **Refund limits live in a trigger.** A CHECK can't see other rows, so `check_refund_total` locks the original payment and rejects refunds that exceed it, are in another currency, or target a payment that didn't succeed.
- **Provider IDs are unique.** `UNIQUE (provider, provider_ref)` makes webhook retries idempotent: insert, and on conflict update the status.
- **Tags are per business and many-to-many.** `tags` is unique on `(business_id, name)` with a `citext` name, so "VIP" and "vip" can't both exist. `customer_tags` uses composite FKs, so a customer can't get another business's tag. Tags are free-form labels with no built-in meaning; the schema doesn't enforce any behaviour from them. Tagging only customers is an assumption; the same join pattern works for appointments if you need it.
- **Soft deletes plus an audit log.** `deleted_at` on every table, partial unique indexes so deleted rows don't block reuse of emails, slugs and tag names, and one trigger-driven `audit_log` with full before/after rows and an actor. Details, caveats and the purge path are in the soft deletes section.
- **Left out for now:** time off and holidays (add a `practitioner_time_off` table with a `tstzrange`), customer login/auth, tax and tips, payouts to businesses, and recurring appointments. Use a trigger or app code for `updated_at`.
