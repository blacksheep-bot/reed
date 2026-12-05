# Bookings App – Postgres Schema

## Tables

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- for exclusion constraint
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE businesses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text        NOT NULL,
  slug        citext      NOT NULL,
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
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                        -- target for composite FKs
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
  deleted_at       timestamptz,
  UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  service_id      bigint      NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)
);

-- Weekly recurring working hours (local time in business timezone)
CREATE TABLE practitioner_availability (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  weekday         smallint    NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time        NOT NULL,
  end_time        time        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id)
);

-- One-off time off / blocked time
CREATE TABLE practitioner_time_off (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  during          tstzrange   NOT NULL,
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id)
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
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

-- A recurrence rule. Occurrences are materialised as ordinary rows in `appointments`
-- (a rolling window ahead of today), so conflicts, payments and reminders all work per occurrence.
CREATE TABLE appointment_series (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id       bigint      NOT NULL,
  practitioner_id   bigint      NOT NULL,
  service_id        bigint      NOT NULL,
  customer_id       bigint      NOT NULL,
  frequency         text        NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_count    integer     NOT NULL DEFAULT 1 CHECK (interval_count >= 1),   -- every N days/weeks/months
  by_weekday        smallint[],                -- weekly only, 0 = Sunday; NULL = weekday of start_date
  start_date        date        NOT NULL,      -- local date in the business timezone
  start_time        time        NOT NULL,      -- local wall-clock time, so DST shifts are handled
  until_date        date,                      -- end condition 1: last possible date...
  occurrence_count  integer     CHECK (occurrence_count > 0),   -- ...or end condition 2: N occurrences
  generated_through date,                      -- occurrences exist up to this local date
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  CHECK (until_date IS NULL OR occurrence_count IS NULL),     -- both NULL = open-ended
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (by_weekday IS NULL OR (frequency = 'weekly' AND by_weekday <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE TABLE appointments (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  service_id      bigint      NOT NULL,
  customer_id     bigint      NOT NULL,
  series_id       bigint,                         -- NULL = one-off appointment
  original_starts_at timestamptz,                 -- the slot the rule generated; stays put if rescheduled
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          text        NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents     integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents   integer     NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency        char(3)     NOT NULL,
  notes           text,
  cancelled_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (original_starts_at IS NULL)),
  UNIQUE (business_id, id),                       -- target for payments' composite FK
  UNIQUE (series_id, original_starts_at),         -- generator is idempotent; NOT partial, so a
                                                  -- cancelled/deleted occurrence is never regenerated
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  -- no double-booking a practitioner (cancelled / soft-deleted rows free the slot)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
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
  deleted_at          timestamptz,
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, refund_of_id)   REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL)),
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),      -- deliberately NOT partial: replays must still dedupe
  UNIQUE (business_id, idempotency_key)
);
```

### Audit log

```sql
-- Append-only history of every insert / update / soft-delete / restore / hard delete.
-- No FK to businesses and no deleted_at: the log must outlive the rows it describes.
CREATE TABLE audit_log (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  table_name       text        NOT NULL,
  row_id           bigint      NOT NULL,
  action           text        NOT NULL CHECK (action IN ('INSERT','UPDATE','SOFT_DELETE','RESTORE','DELETE')),
  old_data         jsonb,                       -- NULL on INSERT
  new_data         jsonb,                       -- NULL on DELETE
  changed_columns  text[],                      -- UPDATE / SOFT_DELETE / RESTORE only
  actor_type       text        NOT NULL DEFAULT 'system',   -- 'user', 'customer', 'system', 'webhook', ...
  actor_id         text,
  request_id       text,                        -- correlate with app logs
  occurred_at      timestamptz NOT NULL DEFAULT now()
);

-- Generic row trigger. SECURITY DEFINER so the app role needs no write access to audit_log.
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  old_j jsonb; new_j jsonb; rec jsonb; act text; cols text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    new_j := to_jsonb(NEW); rec := new_j; act := 'INSERT';
  ELSIF TG_OP = 'UPDATE' THEN
    old_j := to_jsonb(OLD); new_j := to_jsonb(NEW); rec := new_j;
    IF old_j = new_j THEN RETURN NULL; END IF;                    -- no-op update
    SELECT array_agg(n.key ORDER BY n.key) INTO cols
      FROM jsonb_each(new_j) n WHERE old_j -> n.key IS DISTINCT FROM n.value;
    act := CASE
      WHEN old_j->>'deleted_at' IS NULL     AND new_j->>'deleted_at' IS NOT NULL THEN 'SOFT_DELETE'
      WHEN old_j->>'deleted_at' IS NOT NULL AND new_j->>'deleted_at' IS NULL     THEN 'RESTORE'
      ELSE 'UPDATE' END;
  ELSE
    old_j := to_jsonb(OLD); rec := old_j; act := 'DELETE';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data,
                         changed_columns, actor_type, actor_id, request_id)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (rec->>'id')::bigint
         ELSE (rec->>'business_id')::bigint END,
    TG_TABLE_NAME, (rec->>'id')::bigint, act, old_j, new_j, cols,
    coalesce(nullif(current_setting('app.actor_type', true), ''), 'system'),
    nullif(current_setting('app.actor_id',   true), ''),
    nullif(current_setting('app.request_id', true), '')
  );
  RETURN NULL;
END $$;

-- Make the log immutable, even for the table owner
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- Per request / transaction, alongside app.business_id:
--   SELECT set_config('app.actor_type', 'user', true), set_config('app.actor_id', '17', true),
--          set_config('app.request_id', 'req_abc123', true);
```

### Soft delete

```sql
-- Turn any DELETE into "set deleted_at", so a stray DELETE can never destroy data.
CREATE FUNCTION soft_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL',
                 TG_TABLE_SCHEMA, TG_TABLE_NAME) USING OLD.id;
  RETURN NULL;                                  -- cancel the real DELETE
END $$;

-- Attach soft-delete and audit triggers to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'businesses','practitioners','services','practitioner_services','practitioner_availability',
    'practitioner_time_off','customers','appointment_series','appointments','payments'
  ] LOOP
    EXECUTE format('CREATE TRIGGER a_soft_delete BEFORE DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION soft_delete()', t);
    EXECUTE format('CREATE TRIGGER z_audit AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END $$;

-- Restore:  UPDATE customers SET deleted_at = NULL WHERE id = 42;
-- Live rows: WHERE deleted_at IS NULL    (or wrap each table in a `<table>_live` view)
-- True erasure (e.g. GDPR): admin role runs  ALTER TABLE x DISABLE TRIGGER a_soft_delete;  then DELETEs.
```

### Tenant isolation (row-level security)

Foreign keys stop cross-tenant *links*. RLS stops cross-tenant *reads and writes*, even if a query forgets its `WHERE business_id = …`.

```sql
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','services','practitioner_services','practitioner_availability','practitioner_time_off',
    'customers','appointment_series','appointments','payments'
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

-- audit_log: tenants can read their own history, never write it.
-- (ENABLE only, not FORCE: the SECURITY DEFINER trigger runs as the owner and inserts.)
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::bigint);
REVOKE ALL ON audit_log FROM PUBLIC;
GRANT SELECT ON audit_log TO app_user;           -- app_user = the application's login role

-- per request / transaction, after authenticating the user:
--   SELECT set_config('app.business_id', '42', true);   -- true = transaction-local
```

The app must connect as a role that is **not** the table owner and does not have `BYPASSRLS`. Use a separate admin role for migrations and for signing up new businesses, since `INSERT` into `businesses` is blocked by the policy above.

## Indexes

Organised by the query each one serves. Primary keys and the `UNIQUE` constraints in the table definitions (including the composite `(business_id, id)` FK targets) are not repeated here. Run this after the tables. It needs `pg_trgm` for fuzzy name search:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ── Uniqueness among live rows (a soft-deleted row must not block re-creating it) ──────────
CREATE UNIQUE INDEX businesses_slug_live       ON businesses (slug)                          WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX practitioners_email_live   ON practitioners (business_id, email)         WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX customers_email_live       ON customers (business_id, email)             WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX practitioner_services_live ON practitioner_services (practitioner_id, service_id) WHERE deleted_at IS NULL;

-- ── 1. Calendar: "practitioner X's appointments this day/week" ─────────────────────────────
-- Includes completed/cancelled/no-show, so it can't use the exclusion constraint's index.
CREATE INDEX appointments_practitioner_calendar
  ON appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL;

-- ── 2. Business-wide schedule: "everything on Tuesday", "all pending this week" ───────────
CREATE INDEX appointments_business_schedule
  ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;

-- ── 3. Slot search: "is X free from t1 to t2?" ────────────────────────────────────────────
-- (a) Existing bookings: served by the GiST index behind the EXCLUDE constraint on appointments.
--     The query must repeat its predicate to use it:
--       WHERE practitioner_id = $1 AND tstzrange(starts_at, ends_at) && tstzrange($2, $3)
--         AND status IN ('pending','confirmed') AND deleted_at IS NULL
-- (b) Time off overlapping the window:
CREATE INDEX practitioner_time_off_overlap
  ON practitioner_time_off USING gist (practitioner_id, during) WHERE deleted_at IS NULL;
-- (c) Weekly working hours:
CREATE INDEX practitioner_availability_lookup
  ON practitioner_availability (practitioner_id, weekday) WHERE deleted_at IS NULL;

-- ── 4. Booking-flow pickers ───────────────────────────────────────────────────────────────
-- "Active services / practitioners for this business, by name"
CREATE INDEX services_business_name      ON services (business_id, name)      WHERE deleted_at IS NULL AND active;
CREATE INDEX practitioners_business_name ON practitioners (business_id, name) WHERE deleted_at IS NULL AND active;
-- "Which practitioners offer service S?" (the reverse direction is covered by practitioner_services_live)
CREATE INDEX practitioner_services_by_service
  ON practitioner_services (service_id, practitioner_id) WHERE deleted_at IS NULL;

-- ── 5. Customers ──────────────────────────────────────────────────────────────────────────
-- By email: customers_email_live above.  By phone:
CREATE INDEX customers_phone ON customers (business_id, phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
-- Typeahead / fuzzy search by name (ILIKE '%ann%', similarity()):
CREATE INDEX customers_name_trgm ON customers USING gin (name gin_trgm_ops) WHERE deleted_at IS NULL;
-- Customer history, newest first:
CREATE INDEX appointments_customer_history
  ON appointments (customer_id, starts_at DESC) WHERE deleted_at IS NULL;

-- ── 6. Payments ───────────────────────────────────────────────────────────────────────────
-- "All payments for this appointment" (balance owed, refund screen)
CREATE INDEX payments_appointment ON payments (appointment_id) WHERE deleted_at IS NULL;
-- "Refunds already issued against payment P" (checking the refundable remainder)
CREATE INDEX payments_refund_of ON payments (refund_of_id) WHERE refund_of_id IS NOT NULL;
-- Business ledger / reports by date
CREATE INDEX payments_business_ledger ON payments (business_id, created_at DESC) WHERE deleted_at IS NULL;
-- Cleanup job: stale pending attempts (cross-tenant, runs as the admin role)
CREATE INDEX payments_stale_pending ON payments (created_at) WHERE status = 'pending' AND deleted_at IS NULL;
-- Webhook lookup by provider ID and idempotent retries: the UNIQUE constraints on payments.

-- ── 7. Recurring series ───────────────────────────────────────────────────────────────────
-- "This series' occurrences, in order" (edit this-and-following, cancel series)
CREATE INDEX appointments_series ON appointments (series_id, starts_at)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL;
-- Generator job: "open series whose generated window needs extending" (cross-tenant)
CREATE INDEX appointment_series_to_extend ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND (until_date IS NULL OR generated_through < until_date);
-- Dedupe on (series_id, original_starts_at): the UNIQUE constraint on appointments.

-- ── 8. Background jobs ────────────────────────────────────────────────────────────────────
-- Reminders: "confirmed appointments starting in the next 24h" (cross-tenant)
CREATE INDEX appointments_reminders ON appointments (starts_at)
  WHERE status = 'confirmed' AND deleted_at IS NULL;

-- ── 9. Audit log ──────────────────────────────────────────────────────────────────────────
CREATE INDEX audit_log_row_history ON audit_log (business_id, table_name, row_id, occurred_at DESC);  -- one row's history
CREATE INDEX audit_log_activity    ON audit_log (business_id, occurred_at DESC);                      -- tenant activity feed
```

**Deliberately not indexed**

- Plain `business_id` on child tables. Every real query already leads with a more selective column (practitioner, customer, appointment, date), and the composite unique constraints cover FK checks.
- FK columns such as `appointments.service_id`. Nothing is hard-deleted, so the usual "scan the child table on parent delete" cost doesn't arise. Add one if you build "appointments by service" reports.
- `appointments.status` alone. Low selectivity, and the useful combinations are already in the partial indexes above.

## Rationale

- **Multi-tenancy via `business_id`, enforced in two layers.** `businesses` is the tenant root. Every other table carries a `NOT NULL business_id`, including the child tables (`practitioner_availability`, `practitioner_time_off`, `practitioner_services`). (1) Composite FKs `(business_id, x_id)` make it impossible to link rows across businesses: an appointment can't point at another business's practitioner, service, or customer, and a refund can't point at another business's payment. (2) Row-level security filters every query to the current business, taken from the transaction-local setting `app.business_id`. Unique constraints that should be per-tenant (email, idempotency key) are scoped to `business_id`.
- **Deliberately global:** `UNIQUE (provider, provider_payment_id)`, because provider IDs are globally unique and webhooks need to find the row. `businesses.slug` is also global, since it's the public URL.
- **Soft delete on every table** via a nullable `deleted_at timestamptz`, with `NULL` meaning live. A `BEFORE DELETE` trigger rewrites any `DELETE` into `UPDATE … SET deleted_at = now()`, so no code path, ORM, or ad-hoc query can destroy data by accident. Restoring is setting it back to `NULL`. `audit_log` is the one exception (see below).
- **Consequences of soft delete, handled in the schema:**
  - *Uniqueness is on live rows only.* Email, slug, and the practitioner–service pairs use partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted customer's email can be reused. This is also why the join table got a surrogate `id`: a composite primary key would block re-adding a removed pair.
  - *No more `ON DELETE CASCADE`.* Nothing is physically deleted, so cascades never fire. Soft-deleting a parent does **not** automatically hide its children. The app must delete or ignore them (for example, soft-delete a practitioner's availability and time-off in the same transaction).
  - *Double-booking constraint* now ignores soft-deleted appointments, so a removed booking frees its slot.
  - *Queries must filter `deleted_at IS NULL`.* Hot-path indexes are partial for the same reason. If forgetting the filter worries you, add a `<table>_live` view per table and query those.
  - *Soft-deleted parents can still be referenced.* The FKs can't tell, so the app must refuse to book a deleted practitioner or service.
  - *`active` stays.* It means "temporarily unavailable" (e.g. a practitioner on leave). `deleted_at` means "removed".
- **Audit log** is one generic table fed by a row trigger on every table, so coverage can't be forgotten per feature. Each entry stores the full old and new row as `jsonb`, plus the list of changed columns. The action distinguishes `SOFT_DELETE` and `RESTORE` from a plain `UPDATE`. No-op updates are skipped. Trade-offs: `jsonb` snapshots survive schema changes without migrations, but are bulky and not strongly typed.
- **Who did it** comes from transaction-local settings (`app.actor_type`, `app.actor_id`, `app.request_id`), set alongside `app.business_id`. If the app forgets, the row records `system` rather than failing.
- **Audit integrity.** The trigger function is `SECURITY DEFINER`, so the app role can read the log (own tenant only, via RLS) but cannot write to it. Update, delete, and truncate are blocked by triggers, so entries are append-only even for the owner. Only a superuser can bypass that. The log has no FK to `businesses` and no `deleted_at`, so it outlives what it describes.
- **Audit log and personal data.** Snapshots contain customer PII, so a true erasure request (the `DISABLE TRIGGER` route above) must also scrub matching `audit_log` rows. This needs a privileged, separately audited procedure, since the log is otherwise immutable.
- **`timestamptz` everywhere**, with the business's IANA `timezone` stored on `businesses`. Weekly availability uses local `time` and is interpreted in that zone, so DST works correctly.
- **Money as integer cents** plus a currency code. The appointment copies price and currency from the service at booking time, so later price changes don't rewrite history. `ends_at` is likewise stored, not derived, for the same reason.
- **`practitioner_services` join table** models who can do what. Availability and time-off are separate tables, so slot search = availability − time off − existing appointments.
- **Customers are per business**, with unique `(business_id, email)` among live rows. Postgres treats NULLs as distinct, so customers without email are fine. If you want a global login identity later, add a `users` table and link to it.
- **Status as `text` + CHECK** rather than a native enum, because it's easier to change.
- **Recurring appointments are a rule table plus materialised rows.** `appointment_series` holds the rule (daily/weekly/monthly, every N, optional weekdays, end by date or count, or open-ended). A background job turns it into normal `appointments` rows a rolling window ahead (say 8–12 weeks), advancing `generated_through`. The alternative, expanding rules at query time, would mean the double-booking constraint, payments, reminders, and per-visit edits all have to understand recurrence. Materialising keeps every one of those unchanged.
- **Indexing approach.** Indexes follow the screens and jobs, and most are partial on `deleted_at IS NULL`, which keeps them small and matches what queries actually read. A query only uses a partial index if it repeats the predicate, so the live-rows filter has to be in every query (or view). RLS adds a `business_id` filter to every query automatically, so tenant-scoped indexes lead with the selective column where one exists (practitioner, customer), and with `business_id` only for tenant-wide listings. Cross-tenant job indexes (reminders, stale payments, series extension) have no `business_id`, and those jobs must run as the admin role. Every index adds write cost, and the audit trigger already doubles each write, so resist adding more without an `EXPLAIN` showing the need.
- **Local time, not UTC, in the rule.** `start_date` + `start_time` are wall-clock in the business timezone, converted per occurrence (`(date + time) AT TIME ZONE businesses.timezone`). A 9:00 weekly slot stays at 9:00 across daylight-saving changes.
- **Editing and cancelling.** *This occurrence only:* edit or cancel that appointment row. `original_starts_at` still records the slot the rule produced, so it's not regenerated. *This and following:* set `until_date` on the old series (and soft-delete or cancel its future rows), then create a new series. *Whole series:* soft-delete the series and cancel its future rows. Past occurrences are never touched.
- **Idempotent generation.** `UNIQUE (series_id, original_starts_at)` is deliberately not partial: a cancelled or soft-deleted occurrence keeps its row, so re-running the job can't resurrect it.
- **Conflicts at generation time.** The `EXCLUDE` constraint applies to each occurrence, so one that collides with an existing booking or another series is rejected. The job should insert each occurrence in its own savepoint and **skip and report conflicts** (to the business or customer) rather than fail the whole batch. The schema doesn't record skipped occurrences; add an `appointment_series_conflicts` table if you need that.
- **Price and deposit are snapshotted per occurrence** when it is generated, like any appointment. A later service price change affects only occurrences generated afterwards. Each occurrence has its own payments, so a deposit covers one visit, not the whole series.
- **Payments are an append-only ledger.** A deposit, a balance payment, and a refund are each their own row, with a positive amount and a `kind`. Nothing is edited into a negative or overwritten, so you keep a full audit trail. A partial refund is just a refund row smaller than the original, and multiple refunds per payment are allowed. Soft-deleting a payment row hides it from queries but should be reserved for data-entry mistakes: refunds are new rows, not deletions.
- **Deposit amount is snapshotted** onto the appointment from `services.deposit_cents`, like price. Amount paid = `sum(succeeded deposit/balance) − sum(succeeded refund)`, counting only live rows. Only `succeeded` rows count, so failed or pending attempts stay visible without affecting balances.
- **Refund integrity.** The CHECK ties `refund_of_id` to `kind = 'refund'`, and the composite FK keeps the refund in the same business as the original. **Not enforced by the schema:** that refunds don't exceed the original payment, and that the refund's appointment matches the original's. Enforce that in the app under a row lock on the original payment (`SELECT … FOR UPDATE`), or with a trigger.
- **Idempotency and provider IDs.** `UNIQUE (provider, provider_payment_id)` makes webhook replays harmless. `idempotency_key` prevents double-charging on client retries. Both allow NULLs, which suits cash payments. They are deliberately not partial: a soft-deleted payment must still block a replay.
- **Card data is never stored**, only the provider's reference IDs. Cancellation policy (whether the deposit is refunded) lives in app logic. It writes a refund row when appropriate.
- **Not included (add as needed):** partitioning and a retention policy for `audit_log` (it grows with every write; partition by `occurred_at`), a purge job for old soft-deleted rows, `updated_at` triggers, payouts/fees reconciliation, reminders/notifications, iCal `RRULE` import/export (the structured columns map onto it, but nth-weekday-of-month rules like "first Monday" aren't modelled), multi-location, and a `users` auth table.

## Changelog

1. **Initial design:** businesses, staff, services, customers, appointments, plus availability and time-off tables.
2. **Payments:** append-only `payments` ledger for deposits, balance payments and refunds. Deposit amounts added to services and appointments.
3. **Customer tagging:** `tags` and `customer_tags`. *Removed in step 7.*
4. **Multi-tenant:** `business_id` on every table, composite foreign keys, and row-level security. Also fixed a missing unique constraint on `appointments` that `payments` depended on.
5. **Rename:** staff became practitioners, in tables, columns, indexes and docs. The role value `'staff'` became `'practitioner'`.
6. **Soft deletes and audit log:** `deleted_at` on every table, a trigger turning `DELETE` into a soft delete, partial unique indexes, and an append-only `audit_log`.
7. **Dropped tagging:** removed `tags` and `customer_tags` and every reference to them.
8. **Recurring appointments:** `appointment_series` rule table, with occurrences materialised as normal appointments.
9. **Indexes section:** all indexes consolidated and grouped by query pattern.
