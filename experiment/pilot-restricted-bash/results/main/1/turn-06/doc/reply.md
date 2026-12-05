# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');

-- Every table below has deleted_at (NULL = live). Uniqueness among live rows is
-- enforced with partial unique indexes (WHERE deleted_at IS NULL), so a deleted
-- email/name/slug can be reused.

CREATE TABLE businesses (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text        NOT NULL,
  slug         citext      NOT NULL,
  timezone     text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
  email        citext,
  phone        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',  -- 'owner' | 'manager' | 'practitioner'
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  description      text,
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0,  -- deposit required to book
  currency         char(3)     NOT NULL DEFAULT 'USD',
  is_active        boolean     NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX services_name_live ON services (business_id, name) WHERE deleted_at IS NULL;

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id  bigint NOT NULL,
  practitioner_id bigint NOT NULL,
  service_id   bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);
-- replaces the old PRIMARY KEY so a link can be removed and re-added
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id) WHERE deleted_at IS NULL;

-- recurring weekly working hours (local time in the business timezone)
CREATE TABLE practitioner_working_hours (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint   NOT NULL,
  practitioner_id bigint NOT NULL,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time   time     NOT NULL,
  end_time     time     NOT NULL,
  deleted_at   timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id) WHERE deleted_at IS NULL;

-- one-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL,
  practitioner_id bigint   NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  reason       text,
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_time_off (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL;

CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- TAGS: per-business labels that can be attached to customers
CREATE TABLE tags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext      NOT NULL,                 -- e.g. 'VIP', 'allergy'
  color        text,                                 -- optional UI hint, e.g. '#ff8800'
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  business_id  bigint      NOT NULL,
  customer_id  bigint      NOT NULL,
  tag_id       bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE UNIQUE INDEX customer_tags_live ON customer_tags (customer_id, tag_id) WHERE deleted_at IS NULL;
CREATE INDEX ON customer_tags (tag_id, customer_id) WHERE deleted_at IS NULL;  -- "all customers with tag X"

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   bigint      NOT NULL,
  practitioner_id bigint    NOT NULL,
  service_id    bigint      NOT NULL,
  customer_id   bigint      NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        appointment_status NOT NULL DEFAULT 'pending',
  price_cents   integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer     NOT NULL DEFAULT 0,                 -- snapshot at booking time
  currency      char(3)     NOT NULL,
  customer_note text,
  cancelled_at  timestamptz,
  cancel_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (business_id, id),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- a practitioner cannot have overlapping active appointments (soft-deleted ones don't count)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (customer_id, starts_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioners (business_id) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX ON services (business_id) WHERE is_active AND deleted_at IS NULL;

-- PAYMENTS: deposits and refunds
CREATE TYPE payment_status AS ENUM
  ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded');
CREATE TYPE refund_status AS ENUM ('pending', 'succeeded', 'failed');

-- one row per deposit charge
CREATE TABLE payments (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint      NOT NULL,
  appointment_id    bigint      NOT NULL,
  amount_cents      integer     NOT NULL CHECK (amount_cents > 0),
  currency          char(3)     NOT NULL,
  status            payment_status NOT NULL DEFAULT 'pending',
  provider          text        NOT NULL DEFAULT 'stripe',
  provider_payment_id text      NOT NULL,       -- e.g. Stripe PaymentIntent id
  idempotency_key   text        NOT NULL,
  failure_reason    text,
  paid_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  UNIQUE (business_id, id),
  -- provider ids and idempotency keys stay unique even for soft-deleted rows:
  -- they identify real external events and must never be reused
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id)
);

-- one row per refund; many refunds allowed per payment (partial refunds)
CREATE TABLE refunds (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  payment_id         bigint      NOT NULL,
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),
  status             refund_status NOT NULL DEFAULT 'pending',
  reason             text,
  provider_refund_id text        UNIQUE,
  idempotency_key    text        NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (appointment_id) WHERE deleted_at IS NULL;
CREATE INDEX ON refunds (payment_id) WHERE deleted_at IS NULL;

-- Guard: total live, non-failed refunds can never exceed the amount paid
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE
  paid  integer;
  total integer;
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
  SELECT amount_cents INTO paid FROM payments WHERE id = NEW.payment_id FOR UPDATE;
  SELECT COALESCE(SUM(amount_cents), 0) INTO total
    FROM refunds
   WHERE payment_id = NEW.payment_id
     AND status <> 'failed'
     AND deleted_at IS NULL
     AND id IS DISTINCT FROM NEW.id;
  IF NEW.status <> 'failed' AND total + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refunds (%) exceed payment amount (%)', total + NEW.amount_cents, paid;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_cap
  BEFORE INSERT OR UPDATE OF amount_cents, status, deleted_at ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- ---------------------------------------------------------------------------
-- SOFT DELETE: a plain DELETE becomes UPDATE ... SET deleted_at = now()
-- ---------------------------------------------------------------------------
CREATE FUNCTION soft_delete_instead() RETURNS trigger AS $$
BEGIN
  -- Run the soft delete as a hard-delete bypass only when explicitly asked:
  --   SET LOCAL app.hard_delete = 'on';   (e.g. GDPR erasure job)
  IF current_setting('app.hard_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE ctid = $1 AND deleted_at IS NULL',
                 TG_TABLE_SCHEMA, TG_TABLE_NAME) USING OLD.ctid;
  RETURN NULL;  -- cancel the real delete
END $$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- AUDIT LOG: append-only history of every insert / update / delete / restore
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  bigint,              -- tenant, NULL only for rows without one
  table_name   text        NOT NULL,
  row_id       bigint,              -- NULL for join tables (see row_data)
  action       text        NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','hard_delete')),
  actor_id     text,                -- from SET LOCAL app.actor_id = '...'
  actor_ip     text,                -- optional: app.actor_ip
  request_id   text,                -- optional: app.request_id
  txid         bigint      NOT NULL DEFAULT txid_current(),
  old_data     jsonb,
  new_data     jsonb,
  changed      text[]               -- column names that changed (updates only)
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);
CREATE INDEX ON audit_log (actor_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
  cols text[];
BEGIN
  IF TG_OP = 'INSERT' THEN act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN act := 'hard_delete';
  ELSIF o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
  ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN act := 'restore';
  ELSE act := 'update';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO cols
      FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM value AND key <> 'updated_at';
    IF act = 'update' AND cols IS NULL THEN RETURN NULL; END IF;  -- no-op update
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, actor_ip, request_id, old_data, new_data, changed)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint ELSE (r->>'business_id')::bigint END,
    TG_TABLE_NAME,
    CASE WHEN r ? 'id' THEN (r->>'id')::bigint END,
    act,
    current_setting('app.actor_id', true),
    current_setting('app.actor_ip', true),
    current_setting('app.request_id', true),
    o, n, cols
  );
  RETURN NULL;
END $$ LANGUAGE plpgsql;

-- audit_log itself is immutable
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_change
  BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- attach soft delete + audit to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'businesses','practitioners','services','practitioner_services',
    'practitioner_working_hours','practitioner_time_off','customers','tags',
    'customer_tags','appointments','payments','refunds']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION soft_delete_instead()',
                   t || '_soft_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()',
                   t || '_audit', t);
  END LOOP;
END $$;
```

### Using it from the app

```sql
BEGIN;
SET LOCAL app.actor_id = 'practitioner:42';   -- who is acting; set once per transaction
SET LOCAL app.request_id = 'req_abc123';
DELETE FROM customers WHERE id = 7;           -- becomes a soft delete, audited as 'soft_delete'
COMMIT;

-- restore
UPDATE customers SET deleted_at = NULL WHERE id = 7;   -- audited as 'restore'

-- normal reads must filter
SELECT * FROM customers WHERE business_id = 1 AND deleted_at IS NULL;
```

## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every table except `businesses` (the tenant itself) carries a non-null `business_id`, including the join and child tables. Composite unique keys `(business_id, id)` plus composite foreign keys make it impossible for an appointment to link a practitioner from one business to a customer from another. It also makes row-level security easy to add later.
- **Customers belong to a business, not globally.** The same person at two businesses is two rows. If you later want a global account, add a nullable `user_id`.
- **Double-booking is prevented in the database.** The `EXCLUDE USING gist` constraint is race-safe. It applies only to live `pending`/`confirmed` rows, so cancelled or soft-deleted slots are reusable. Back-to-back appointments are allowed.
- **`timestamptz` for instants, `time` for recurring hours.** Working hours are local wall-clock times in `businesses.timezone`, so DST doesn't shift them.
- **Money as integer cents plus currency.** `appointments.price_cents` and `deposit_cents` are snapshots, so later service price changes don't rewrite history.
- **`ends_at` is stored, not derived.** Later duration edits don't change existing bookings.
- **Soft delete on every table via `deleted_at`.** `NULL` means live. A `BEFORE DELETE` trigger turns any `DELETE` into `UPDATE ... SET deleted_at = now()`, so existing code and tools can't destroy rows by accident. A real purge needs `SET LOCAL app.hard_delete = 'on'` (for erasure requests), and is still audited as `hard_delete`. `is_active` and `status` remain separate: they mean "not offered / cancelled", not "deleted".
- **Uniqueness only among live rows.** Unique constraints on slug, email, tag name, service name and the join-table pairs became partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted value can be reused. The join tables lost their primary key for the same reason. Payment and refund provider IDs and idempotency keys stay globally unique, deleted or not, since they identify real external events.
- **Soft delete does not cascade.** Soft-deleting a parent leaves children live, because `ON DELETE CASCADE` only fires on real deletes. Your app (or a later trigger) must soft-delete or hide children, for example the appointments of a deleted customer. Queries must add `deleted_at IS NULL`. Views such as `live_customers` or RLS policies can enforce that.
- **Audit log is append-only and written by triggers.** One `audit_log` row per insert, update, soft delete, restore and hard delete, on every table. It stores old and new row as JSONB, the list of changed columns, `business_id` (for per-tenant history), the transaction id, and who did it. No-op updates are skipped, and `updated_at` alone doesn't count as a change. The log itself rejects `UPDATE`, `DELETE` and `TRUNCATE`.
- **Actor comes from session settings.** Triggers can't know the app user, so the app runs `SET LOCAL app.actor_id` (and optionally `app.actor_ip`, `app.request_id`) at the start of each transaction. If unset, `actor_id` is NULL. Use `SET LOCAL` so it can't leak across pooled connections.
- **Audit log is not soft-deletable and has no FKs.** Its history must outlive the rows it describes. It will grow quickly, so plan to partition by `occurred_at` and archive old partitions. It copies row data, including customer emails and phone numbers, so erasure requests must also scrub it. The `UPDATE` block would need a deliberate bypass for that.
- **Deposits and refunds are separate tables.** `refunds` allows many rows per payment, so partial refunds work. `provider_payment_id` and `provider_refund_id` are unique, so webhook retries can't create duplicates. Update `status` from webhooks, not from the browser redirect.
- **Refund cap enforced in the DB.** A trigger locks the payment row and rejects live refunds that would total more than the amount paid. `payments.status` (`partially_refunded` / `refunded`) is set by the app.
- **No cascade on appointment and payment foreign keys.** Financial records survive cleanup.
- **Tags are per business and many-to-many.** Composite foreign keys stop a customer from getting another business's tag.
- **Not included (add as needed):** refund policy rules, balance payment at the visit, payouts, reminders and notifications, a login/users table, rooms/resources, multi-location, recurring appointments, cascading soft delete, and audit-log partitioning.
