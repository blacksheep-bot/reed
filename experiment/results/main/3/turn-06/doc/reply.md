# Bookings app: Postgres schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for exclusion constraints
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE appointment_status AS ENUM
  ('pending','confirmed','completed','cancelled','no_show');

CREATE TYPE payment_status AS ENUM
  ('pending','succeeded','failed','refunded','partially_refunded');
CREATE TYPE refund_status AS ENUM ('pending','succeeded','failed');

-- Every table has deleted_at (NULL = live). Uniqueness that should be reusable
-- after a delete is a partial unique index on (deleted_at IS NULL).

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL,
  timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner',
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency         char(3)       NOT NULL DEFAULT 'USD',
  deposit_cents    integer       NOT NULL DEFAULT 0,   -- deposit required to book
  is_active        boolean       NOT NULL DEFAULT true,
  CHECK (deposit_cents BETWEEN 0 AND price_cents),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

-- which practitioners can perform which services
-- (re-adding a removed link = UPDATE ... SET deleted_at = NULL, via upsert)
CREATE TABLE practitioner_services (
  business_id bigint NOT NULL,
  practitioner_id    bigint NOT NULL,
  service_id  bigint NOT NULL,
  deleted_at  timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- recurring weekly availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint   NOT NULL,
  practitioner_id    bigint   NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time     NOT NULL,
  end_time    time     NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- one-off blocks: vacation, sick leave, etc.
CREATE TABLE practitioner_time_off (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint    NOT NULL,
  practitioner_id    bigint    NOT NULL,
  period      tstzrange NOT NULL,
  reason      text,
  deleted_at  timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text        NOT NULL,
  email        citext,
  phone        text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;

-- tags a business can apply to its customers (e.g. 'VIP', 'allergy')
CREATE TABLE tags (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext      NOT NULL,
  color       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  business_id bigint      NOT NULL,
  customer_id bigint      NOT NULL,
  tag_id      bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id);

CREATE TABLE appointments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint             NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id     bigint             NOT NULL,
  service_id   bigint             NOT NULL,
  customer_id  bigint             NOT NULL,
  starts_at    timestamptz        NOT NULL,
  ends_at      timestamptz        NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer            NOT NULL CHECK (price_cents >= 0),  -- snapshot
  currency     char(3)            NOT NULL,
  deposit_cents integer           NOT NULL DEFAULT 0,  -- snapshot of required deposit
  notes        text,
  cancelled_at timestamptz,
  created_at   timestamptz        NOT NULL DEFAULT now(),
  updated_at   timestamptz        NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ends_at > starts_at),
  UNIQUE (business_id, id),   -- target for payments' composite FK
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  -- no double-booking a practitioner; soft-deleted rows don't hold a slot
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

-- deposits taken from customers
CREATE TABLE payments (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint         NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id bigint         NOT NULL,
  customer_id    bigint         NOT NULL,
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),
  currency       char(3)        NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  provider       text           NOT NULL,          -- e.g. 'stripe'
  provider_ref   text           NOT NULL,          -- charge / payment intent id
  idempotency_key text          NOT NULL,
  paid_at        timestamptz,
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_ref),            -- stays global: provider ids are never reused
  UNIQUE (business_id, idempotency_key),      -- stays global: a hidden row must still block replays
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id)
);

-- full or partial refunds against a payment
CREATE TABLE refunds (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint        NOT NULL,
  payment_id   bigint        NOT NULL,
  amount_cents integer       NOT NULL CHECK (amount_cents > 0),
  currency     char(3)       NOT NULL,
  status       refund_status NOT NULL DEFAULT 'pending',
  reason       text,
  provider_ref text,
  refunded_at  timestamptz,
  created_at   timestamptz   NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (provider_ref),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (appointment_id);
CREATE INDEX ON refunds (payment_id);

CREATE INDEX ON practitioners (business_id)        WHERE deleted_at IS NULL;
CREATE INDEX ON services (business_id)             WHERE deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone)     WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (customer_id, starts_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_time_off USING gist (practitioner_id, period) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id) WHERE deleted_at IS NULL;
CREATE INDEX ON payments (business_id, customer_id);

-- ───────────────────────── audit log ─────────────────────────

CREATE TYPE audit_action AS ENUM ('insert','update','soft_delete','restore','delete');

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz  NOT NULL DEFAULT clock_timestamp(),
  txid        bigint       NOT NULL DEFAULT txid_current(),
  business_id bigint,                       -- no FK: the log must outlive its rows
  table_name  text         NOT NULL,
  row_pk      jsonb        NOT NULL,        -- {"id": 5} or {"customer_id":1,"tag_id":2}
  action      audit_action NOT NULL,
  actor       text,                         -- from app.actor (see below)
  old_data    jsonb,
  new_data    jsonb,
  changed     text[]                        -- column names that changed (updates)
);
CREATE INDEX ON audit_log (table_name, (row_pk::text), id);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (actor, occurred_at DESC);

-- The app sets the actor per transaction:
--   SELECT set_config('app.actor', 'user:42', true);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act audit_action;
  pk jsonb := '{}';
  col text;
  chg text[];
BEGIN
  IF TG_OP = 'INSERT' THEN act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN act := 'delete';
  ELSE
    IF o = n THEN RETURN NULL; END IF;                -- no-op update
    act := CASE
      WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
      ELSE 'update' END;
    SELECT array_agg(key) INTO chg
      FROM jsonb_each(n) e(key, value) WHERE o->key IS DISTINCT FROM value;
  END IF;

  FOREACH col IN ARRAY TG_ARGV LOOP                   -- pk column names
    pk := pk || jsonb_build_object(col, r->col);
  END LOOP;

  INSERT INTO audit_log (business_id, table_name, row_pk, action, actor, old_data, new_data, changed)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint
         ELSE (r->>'business_id')::bigint END,
    TG_TABLE_NAME, pk, act, current_setting('app.actor', true), o, n, chg);
  RETURN NULL;
END $$;

-- hard DELETE is blocked unless a purge job opts in (SET LOCAL app.allow_purge = 'on')
CREATE FUNCTION block_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_purge', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'hard delete on % is not allowed; set deleted_at instead', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END $$;

-- audit_log is append-only
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- attach to every table (second value = primary key columns)
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('businesses','id'), ('practitioners','id'), ('services','id'),
    ('practitioner_services','practitioner_id,service_id'),
    ('practitioner_working_hours','id'), ('practitioner_time_off','id'),
    ('customers','id'), ('tags','id'),
    ('customer_tags','customer_id,tag_id'),
    ('appointments','id'), ('payments','id'), ('refunds','id')
  ) v(tbl, pk)
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION audit_row(%s)',
      t.tbl || '_audit', t.tbl,
      (SELECT string_agg(quote_literal(c), ',') FROM unnest(string_to_array(t.pk, ',')) c));
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION block_hard_delete()',
      t.tbl || '_no_hard_delete', t.tbl);
  END LOOP;
END $$;
```

## Rationale

- **Multi-tenancy via `business_id`.** Every table except `businesses` itself (the tenant root) carries a `NOT NULL business_id`, including the child tables `practitioner_working_hours` and `practitioner_time_off`. Composite foreign keys such as `(business_id, practitioner_id)` make it impossible for an appointment to link a practitioner, service or customer from a different business. This also makes row-level security simple.
- **Double-booking prevented by the database.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for the same practitioner, even under concurrent requests. Cancelled, completed, no-show and soft-deleted rows are excluded so they don't block slots.
- **`timestamptz` everywhere, with the timezone on the business.** Instants are stored in UTC. Recurring working hours use `time` plus `weekday`, interpreted in `businesses.timezone`, so DST is handled at query time.
- **Stored `ends_at`.** It is derived from the service duration at booking time. Later changes to a service's length or price don't rewrite history. Price and currency are also snapshotted on the appointment.
- **Money as integer cents** with a currency code, which avoids float errors.
- **`practitioner_services` join table** models many-to-many skills. Working hours and time off are separate so availability can be computed as working hours minus time off minus existing appointments.
- **Deposits and refunds.** `services.deposit_cents` sets the required deposit and is snapshotted onto the appointment. `payments` records each deposit charge. `refunds` is a separate table, so a payment can have several partial refunds and the ledger is never edited. `payments.status` is a cache; the source of truth is the payment plus its succeeded refunds.
- **Payment safety.** `(provider, provider_ref)` is unique so webhook retries can't create duplicates. `idempotency_key` guards against double-charging on client retries. The foreign keys have no cascade from appointments.
- **Refund limit not in DDL.** "Sum of succeeded refunds ≤ payment amount" needs a trigger or a locked check (`SELECT ... FOR UPDATE` on the payment) in the refund code path. A plain CHECK can't see other rows.
- **Card data stays with the provider.** Only provider IDs are stored, never card numbers, which keeps PCI scope small.
- **Customers scoped per business.** The same person at two businesses is two rows, which avoids cross-tenant data sharing. Email is unique per business among live rows, but nullable, since some customers book by phone only.
- **Tags.** `tags` are defined per business (name unique among live rows, case-insensitive). `customer_tags` is a join table with composite FKs on `business_id`, so a customer can't get another business's tag. `customer_tags (tag_id)` index supports "all customers with tag X".
- **Soft deletes on every table (`deleted_at`).** `NULL` means live. Hard `DELETE` is blocked by a trigger (unless `app.allow_purge = 'on'`, for a retention/GDPR purge job), so rows are never lost by accident. Consequences:
  - **No automatic cascade.** Soft-deleting a business, practitioner, customer, etc. does not touch child rows. The app must soft-delete children in the same transaction (or filter on the parent being live). The `ON DELETE CASCADE` clauses only matter during a purge.
  - **Unique constraints became partial unique indexes** (`WHERE deleted_at IS NULL`) for slug, emails and tag names, so a deleted value can be reused. Provider refs and idempotency keys stay globally unique on purpose.
  - **Queries must filter `deleted_at IS NULL`.** Partial indexes already include that predicate. Consider a `*_live` view per table or an RLS policy so it can't be forgotten.
  - **Join tables** (`practitioner_services`, `customer_tags`) keep their PK, so re-adding a removed link is an upsert that clears `deleted_at`.
  - **Payments and refunds** have `deleted_at` as requested, but treat it as "hidden from the UI" only. The ledger should still be corrected by new rows, not by deletion.
  - `is_active` stays as a separate "can't be booked right now" flag, distinct from deleted.
- **Audit log.** One append-only `audit_log` table, written by an `AFTER` row trigger on every table (so it also captures changes made outside the app).
  - Each row stores the table, primary key (JSON, so composite keys work), `business_id`, action, actor, full old and new row as JSONB, and the list of changed columns.
  - Actions: `insert`, `update`, `soft_delete`, `restore` (detected from `deleted_at` flipping), and `delete` (purges only). No-op updates are skipped.
  - The actor comes from `set_config('app.actor', ..., true)` set per transaction by the app. It is `NULL` for direct SQL.
  - `audit_log` has no foreign keys, so it survives purges. Update, delete and truncate on it are rejected by triggers; also revoke those privileges from the app role.
  - `txid` groups all changes made in one transaction.
  - It will grow fast. Partition by `occurred_at` (monthly) once it matters.
  - `old_data` and `new_data` hold customer PII (email, phone, notes). A GDPR erasure needs a plan for scrubbing these, which the append-only rule blocks by design; that needs a decision.
- **Identity bigint keys, `citext` emails, and an enum for status.** For multiple locations, add `location_id` to practitioners and appointments.
