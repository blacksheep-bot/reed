# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every table other than `businesses` itself (practitioners, practitioner_working_hours, services, practitioner_services, customers, tags, customer_tags, appointments, payments) carries a non-null `business_id`, and every cross-table reference is a composite `(business_id, id)` foreign key, so tenant isolation is enforced by constraints. Every table except `audit_log` also has a nullable `deleted_at` (soft delete; `NULL` = live), and every change is recorded in `audit_log`. Uniqueness rules that should only apply to live rows are partial unique indexes (`WHERE deleted_at IS NULL`).

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',      -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                       -- soft delete; NULL = live
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                       -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioner_working_hours (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,                 -- local to businesses.timezone
  end_time        time NOT NULL,
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday)
  WHERE deleted_at IS NULL;
```

## Services and customers

```sql
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer NOT NULL DEFAULT 0,   -- 0 = no deposit required
  currency         char(3) NOT NULL DEFAULT 'USD',
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
CREATE TABLE practitioner_services (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  deleted_at      timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id) WHERE deleted_at IS NULL;

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```

## Customer tags

Tags are defined per business and attached to customers through a join table.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 50),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
-- "VIP" and "vip" are the same tag (citext)
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE UNIQUE INDEX customer_tags_live ON customer_tags (customer_id, tag_id) WHERE deleted_at IS NULL;
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id) WHERE deleted_at IS NULL;
```

Find customers with all of several tags:

```sql
SELECT c.* FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id AND ct.deleted_at IS NULL
JOIN tags t ON t.id = ct.tag_id AND t.deleted_at IS NULL
WHERE c.business_id = $1 AND c.deleted_at IS NULL AND t.name = ANY($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);   -- drop HAVING for "any of"
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'confirmed'
               CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),                      -- target for payments FK

  -- same-tenant guarantees
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx ON appointments (practitioner_id, starts_at);
```

## Payments (deposits and refunds)

One row per money movement. A deposit is a `deposit` row; a refund is a `refund` row pointing at the deposit it reverses. Partial and multiple refunds are allowed, and a trigger stops total refunds from exceeding the deposit.

```sql
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  parent_payment_id  uuid,                        -- refund -> the deposit being refunded
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text NOT NULL,               -- e.g. 'stripe'
  provider_ref       text,                        -- charge / refund id at the provider
  idempotency_key    text NOT NULL,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (parent_payment_id IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id)    REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, parent_payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_parent_idx      ON payments (parent_payment_id);

-- Refunds must reference a succeeded deposit on the same appointment and currency,
-- and total non-failed refunds must not exceed the deposit.
CREATE FUNCTION payments_check_refund() RETURNS trigger AS $$
DECLARE
  dep      payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  SELECT * INTO dep FROM payments WHERE id = NEW.parent_payment_id FOR UPDATE;  -- serialises concurrent refunds
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded'
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must reference a succeeded deposit on the same appointment and currency';
  END IF;

  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE parent_payment_id = NEW.parent_payment_id
     AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed deposit (%)', refunded + NEW.amount_cents, dep.amount_cents;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER payments_refund_guard
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_check_refund();
```

Net amount held for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded' AND deleted_at IS NULL
GROUP BY appointment_id;
```

## Soft deletes and audit log

Soft delete is `UPDATE ... SET deleted_at = now()`, and restore sets it back to `NULL`. Hard `DELETE` is blocked on every table unless a purge job sets `app.allow_hard_delete = 'on'` for its transaction. The app sets `app.actor_id` (a user or practitioner uuid) per transaction so the log knows who did it.

```sql
CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   uuid,                 -- no FK: the log must outlive purged tenants
  table_name    text NOT NULL,
  row_id        uuid NOT NULL,
  action        text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id      uuid,                 -- from app.actor_id
  changed_at    timestamptz NOT NULL DEFAULT now(),
  old_data      jsonb,
  new_data      jsonb,
  changed_cols  text[]
);
CREATE INDEX audit_log_row_idx      ON audit_log (table_name, row_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, changed_at DESC);

-- audit_log is append-only
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  act text;
  cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NEW; END IF;                       -- no-op update
    act := CASE WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
                ELSE 'update' END;
    SELECT array_agg(key) INTO cols FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM value;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data, changed_cols)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (COALESCE(n, o)->>'id')::uuid
         ELSE (COALESCE(n, o)->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (COALESCE(n, o)->>'id')::uuid,
    act,
    NULLIF(current_setting('app.actor_id', true), '')::uuid,
    o, n, cols
  );
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;

CREATE FUNCTION block_hard_delete() RETURNS trigger AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;

-- attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioner_working_hours','services',
    'practitioner_services','customers','tags','customer_tags','appointments','payments'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION block_hard_delete()',
                   t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()',
                   t || '_audit', t);
  END LOOP;
END $$;
```

Usage:

```sql
BEGIN;
SELECT set_config('app.actor_id', '<user uuid>', true);       -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE id = $1 AND business_id = $2;
COMMIT;

-- history of one row
SELECT changed_at, action, actor_id, changed_cols FROM audit_log
WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```

## Rationale

- **Double-booking is prevented by the database.** The `EXCLUDE ... gist` constraint rejects overlapping `pending`/`confirmed` appointments for one practitioner, so races between concurrent requests can't slip through. Cancelled and no-show rows drop out of the constraint and keep history.
- **Every table is scoped to a business.** This includes the join tables `practitioner_working_hours`, `practitioner_services` and `customer_tags`. Each has its own `business_id`, so row-level security and per-tenant exports or deletes need no joins.
- **Tenant integrity via composite FKs.** `(business_id, x_id)` references stop an appointment from pointing at a practitioner, service or customer from a different business. It also makes row-level security simple (`business_id = current_setting(...)`).
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. `businesses.timezone` is used to interpret `practitioner_working_hours` and to render times.
- **`ends_at` is stored, not derived.** If a service's duration changes later, existing appointments keep their original length. `price_cents`/`currency` are snapshotted for the same reason.
- **Customers are per business.** The same person at two businesses is two rows. That avoids cross-tenant data sharing. Add a global `users` table later if you want customer logins across businesses.
- **Tags are per business and many-to-many.** Composite FKs on `customer_tags` stop a customer from getting another business's tag. Names are unique per business and case-insensitive. Deleting a tag removes only its links, and deleting a customer removes their links.
- **`practitioner_services` join table** models who can perform what, which is needed for availability queries.
- **Money as integer cents** plus a currency code, so there are no float rounding issues.
- **Text + CHECK instead of enums.** It is easier to change statuses in a migration. `citext` makes emails case-insensitive.
- **Soft deletes on every table, separate from `is_active`/`status`.** `deleted_at` means "removed, restorable"; `is_active` and `status` stay as business states. Hard `DELETE` is blocked by trigger, so a stray query or an `ON DELETE CASCADE` can't destroy data silently.
- **Uniqueness only among live rows.** Emails, slugs, tag names, `practitioner_services` and `customer_tags` pairs use partial unique indexes, so a soft-deleted row doesn't block re-creating the same value. The double-booking constraint ignores soft-deleted appointments too. The join tables got a surrogate `id` primary key so rows can be deleted and re-added.
- **Soft deletes don't cascade.** Deleting a customer doesn't mark their appointments or tags deleted; do that explicitly in the same transaction if you want it. Queries must filter `deleted_at IS NULL` (consider views or RLS); foreign keys do not check it.
- **Audit log is trigger-based and append-only.** One generic trigger writes old and new row as JSONB, the changed columns, and the actor from `app.actor_id`. Inserts, updates, soft deletes, restores and purges are distinguished. It has no FK to `businesses`, so history survives a purge. Because it copies full rows, treat it as sensitive: it holds customer PII and needs its own retention and redaction policy.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows, never edits to a balance, so history is auditable. Amounts are positive and `kind` gives direction. Refunds link to their deposit and a locking trigger prevents over-refunding under concurrency. `idempotency_key` and `UNIQUE (provider, provider_ref)` make retries and duplicate webhooks safe. Deposit amounts are snapshotted on the appointment like price.
- **Not included, on purpose:** time off or holidays, recurring appointments, balance payments beyond the deposit, payouts, reminders. Card data is never stored; keep only the provider's reference ids. Each fits as a new table keyed on `practitioner_id` or `appointment_id`.
