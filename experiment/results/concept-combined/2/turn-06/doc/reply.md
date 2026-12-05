# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a `business`. Tables: `businesses`, `practitioners`, `services`, `practitioner_services` (join), `practitioner_working_hours`, `practitioner_time_off`, `customers`, `appointments`, `payments`, `tags`, `customer_tags` (join), plus `audit_log`. Every table has a `deleted_at` column (soft delete), and every change is recorded in `audit_log`.

## Extensions and types

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails/slugs

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```

## Core tables

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',        -- IANA name, e.g. 'Europe/Berlin'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                         -- soft delete: NULL = live
);

CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id),
  name             text NOT NULL,
  description      text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3) NOT NULL DEFAULT 'USD',
  deposit_cents    integer NOT NULL DEFAULT 0,       -- deposit required to book
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents BETWEEN 0 AND price_cents)
);

CREATE TABLE customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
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

## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,   -- re-adding a removed link = UPDATE ... SET deleted_at = NULL
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Recurring weekly hours, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off absences (holidays, sick days)
CREATE TABLE practitioner_time_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  during      tstzrange NOT NULL,
  reason      text,
  deleted_at  timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
```

## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,  -- soft delete (distinct from status = 'cancelled')

  CHECK (ends_at > starts_at),

  UNIQUE (business_id, id),  -- target for tenant-safe FKs from payments

  -- tenant-safe foreign keys: all referenced rows must belong to the same business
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
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
CREATE INDEX practitioner_time_off_idx              ON practitioner_time_off USING gist (practitioner_id, during);
```

## Payments (deposits and refunds)

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               payment_kind NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  refunds_payment_id uuid,                                       -- set only on refunds
  provider           text NOT NULL,                              -- e.g. 'stripe'
  provider_ref       text,                                       -- charge / refund id at the provider
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, appointment_id)     REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_ref)                                -- idempotent webhooks
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refunds_idx     ON payments (refunds_payment_id);

-- A refund must target a succeeded deposit on the same appointment and
-- may not push total refunds (pending + succeeded) above the deposit.
CREATE FUNCTION check_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dep payments%ROWTYPE; refunded integer;
BEGIN
  IF NEW.kind <> 'refund' THEN RETURN NEW; END IF;
  SELECT * INTO dep FROM payments WHERE id = NEW.refunds_payment_id FOR UPDATE;
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded' OR dep.deleted_at IS NOT NULL
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must target a succeeded deposit on the same appointment';
  END IF;
  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE refunds_payment_id = dep.id AND status <> 'failed'
        AND deleted_at IS NULL AND id <> NEW.id;
  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds deposit';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund();
```

## Customer tags

```sql
-- Tags are defined per business, then attached to customers
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         citext NOT NULL CHECK (length(btrim(name)) > 0),  -- 'VIP', 'vip' are the same tag
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),          -- optional UI colour
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

-- Many-to-many: a customer can have many tags, a tag many customers
CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  -- tenant-safe: customer and tag must belong to the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X" (the PK already covers "tags for customer Y")
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Example queries:

```sql
-- tag a customer (idempotent; also restores a previously removed link)
INSERT INTO customer_tags (business_id, customer_id, tag_id)
VALUES ($1, $2, $3)
ON CONFLICT (customer_id, tag_id) DO UPDATE SET deleted_at = NULL;

-- customers having ALL of a set of tags
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id AND ct.deleted_at IS NULL
JOIN tags t ON t.id = ct.tag_id AND t.deleted_at IS NULL
WHERE c.business_id = $1 AND c.deleted_at IS NULL AND t.name = ANY ($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);
```

## Soft deletes

Every table above has `deleted_at timestamptz` (NULL = live). Rows are never removed by the app; "delete" means setting `deleted_at`.

```sql
-- delete / restore (the audit trigger records these as 'soft_delete' / 'restore')
UPDATE customers SET deleted_at = now()  WHERE business_id = $1 AND id = $2;
UPDATE customers SET deleted_at = NULL   WHERE business_id = $1 AND id = $2;

-- every read filters on live rows
SELECT * FROM customers WHERE business_id = $1 AND deleted_at IS NULL;
```

What changes because of soft deletes:

- **Unique rules are partial.** Slugs, emails and tag names are unique only among live rows (`... WHERE deleted_at IS NULL`), so a deleted customer's email can be reused. The `(business_id, id)` keys that composite FKs point at stay as full unique constraints, because FKs can't target partial indexes.
- **No double-booking** ignores soft-deleted appointments (`deleted_at IS NULL` added to the exclusion constraint's `WHERE`).
- **Refunds** can't target a soft-deleted deposit, and soft-deleted refunds don't count against the deposit's cap.
- **Join rows** (`practitioner_services`, `customer_tags`) keep their primary keys, so re-adding a removed link is an update that clears `deleted_at`, not an insert.
- **Nothing cascades.** `ON DELETE CASCADE` only fires on a real `DELETE`. Soft-deleting a customer does not hide their appointments or tags; the app must delete or filter children itself.

## Audit log

One append-only table, filled by a single generic trigger attached to every table, so it covers changes made by the app, scripts and manual SQL alike.

```sql
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id uuid,                -- tenant of the changed row (NULL only if the row has none)
  table_name  text NOT NULL,
  record_id   text NOT NULL,       -- id, or 'customer_id:tag_id' for join tables
  action      text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data    jsonb,               -- full row before (update/soft_delete/restore/delete)
  new_data    jsonb,               -- full row after  (insert/update/soft_delete/restore)
  actor       text,                -- who did it, from app.actor (see below)
  db_user     text NOT NULL DEFAULT current_user,
  txid        bigint NOT NULL DEFAULT txid_current()
);

CREATE INDEX audit_log_record_idx   ON audit_log (table_name, record_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, occurred_at DESC);

-- Generic trigger. Pass the primary-key columns as arguments when the key isn't `id`.
CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
  keys text[] := CASE WHEN TG_NARGS = 0 THEN ARRAY['id'] ELSE TG_ARGV END;
BEGIN
  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;   -- ignore no-op updates
  act := CASE
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
    ELSE lower(TG_OP) END;
  INSERT INTO audit_log (business_id, table_name, record_id, action, old_data, new_data, actor)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (SELECT string_agg(r->>k, ':' ORDER BY ord) FROM unnest(keys) WITH ORDINALITY AS u(k, ord)),
    act, o, n,
    NULLIF(current_setting('app.actor', true), '')
  );
  RETURN NULL;   -- AFTER trigger: return value ignored
END $$;

-- Attach to every table
CREATE TRIGGER businesses_audit                  AFTER INSERT OR UPDATE OR DELETE ON businesses                  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioners_audit               AFTER INSERT OR UPDATE OR DELETE ON practitioners               FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER services_audit                    AFTER INSERT OR UPDATE OR DELETE ON services                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER customers_audit                   AFTER INSERT OR UPDATE OR DELETE ON customers                   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_working_hours_audit  AFTER INSERT OR UPDATE OR DELETE ON practitioner_working_hours  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_time_off_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_time_off       FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER appointments_audit                AFTER INSERT OR UPDATE OR DELETE ON appointments                FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER payments_audit                    AFTER INSERT OR UPDATE OR DELETE ON payments                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER tags_audit                        AFTER INSERT OR UPDATE OR DELETE ON tags                        FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_services_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_services       FOR EACH ROW EXECUTE FUNCTION audit_row('practitioner_id', 'service_id');
CREATE TRIGGER customer_tags_audit               AFTER INSERT OR UPDATE OR DELETE ON customer_tags               FOR EACH ROW EXECUTE FUNCTION audit_row('customer_id', 'tag_id');

-- The log itself can't be edited or deleted, even by the app's database user
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

Set the actor once per transaction, then read the history:

```sql
-- at the start of each request's transaction (is_local = true)
SELECT set_config('app.actor', 'practitioner:6f1c…', true);

-- history of one appointment
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log
WHERE table_name = 'appointments' AND record_id = $1
ORDER BY id;

-- everything deleted in a business in the last day
SELECT * FROM audit_log
WHERE business_id = $1 AND action IN ('soft_delete', 'delete') AND occurred_at > now() - interval '1 day';
```

## Rationale

- **Tenancy**: every table carries `business_id` (`businesses` itself is the tenant root). Each parent has a `(business_id, id)` unique key and every child uses a composite FK to it, so no row can reference another business's practitioner, service, customer, tag, appointment or payment (including a refund pointing at its deposit). Queries should always filter on `business_id`.
- **No double-booking in the database**: the `EXCLUDE ... gist` constraint on `(practitioner_id, tstzrange)` makes overlaps impossible even under concurrent inserts. Cancelled, completed and no-show rows are excluded so slots free up.
- **Time**: all instants are `timestamptz` (UTC). Recurring working hours are plain `time` plus weekday, interpreted in `businesses.timezone`, which keeps DST correct.
- **Price snapshot**: `appointments.price_cents` copies the service price so later price edits don't rewrite history. `ends_at` is stored (start + duration) for the same reason, and it is what the exclusion constraint uses.
- **Money** is integer cents plus a currency code, never floats.
- **UUID keys** avoid exposing sequential IDs in public booking URLs.
- **Customers per business**: the same person booking at two businesses is two rows. This keeps data isolated. Add a global `users` table later if you need logins.
- **Deletes**: every table is soft-deleted via `deleted_at` (see Soft deletes); `is_active` remains as a separate "hidden but not deleted" flag on practitioners and services. No `ON DELETE CASCADE` on appointments.
- **Payments** are an append-only ledger: a deposit is a `payments` row, a refund is another row pointing at the deposit. Rows are meant to be inserted and status-updated, not edited or deleted; `deleted_at` exists for corrections, and the audit log records any such change. Balance = sum of succeeded deposits minus succeeded refunds.
- **Refund limit** is enforced by a trigger that locks the deposit row, so concurrent refunds can't exceed it.
- **Tags** are per business (unique case-insensitive name) and linked to customers through `customer_tags`. The composite FKs stop a customer from getting another business's tag, and deleting a customer or tag removes only the links.
- **Audit log**: one trigger function on every table writes before/after row images to an append-only `audit_log`, so it catches changes from any client. Soft deletes and restores get their own action names. Actor comes from the `app.actor` setting you set per transaction.: reminders, recurring appointments, practitioner logins. Add them as separate tables referencing `appointments`.
