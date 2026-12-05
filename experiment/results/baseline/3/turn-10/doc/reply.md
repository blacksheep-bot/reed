# Bookings App – Postgres Schema

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;   -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;      -- fuzzy customer-name search

-- Every table below has  deleted_at timestamptz  (NULL = live row).
-- "Delete" in the app means  UPDATE ... SET deleted_at = now().

-- ───────── businesses ─────────
CREATE TABLE businesses (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text        NOT NULL,
  slug         citext      NOT NULL,
  timezone     text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email        citext,
  phone        text,
  currency     char(3)     NOT NULL DEFAULT 'USD',
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

-- ───────── practitioners ─────────
CREATE TABLE practitioners (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id  bigint      NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  full_name    text        NOT NULL,
  email        citext,
  phone        text,
  role         text        NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                       -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

-- ───────── practitioner working hours (weekly recurring) ─────────
CREATE TABLE practitioner_working_hours (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint   NOT NULL,
  practitioner_id bigint   NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time     NOT NULL,             -- local to business timezone
  end_time        time     NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- ───────── time off / blocked time ─────────
CREATE TABLE practitioner_time_off (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  period          tstzrange   NOT NULL,
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- ───────── services ─────────
CREATE TABLE services (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name             text          NOT NULL,
  description      text,
  duration_minutes integer       NOT NULL CHECK (duration_minutes > 0),
  buffer_minutes   integer       NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
  price_cents      integer       NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  deposit_cents    integer       NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- 0 = no deposit
  is_active        boolean       NOT NULL DEFAULT true,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (business_id, id),
  CHECK (deposit_cents <= price_cents)
);

-- which practitioners can perform which services
-- (un-assigning = soft delete; re-assigning = upsert that clears deleted_at)
CREATE TABLE practitioner_services (
  business_id     bigint NOT NULL,
  practitioner_id bigint NOT NULL,
  service_id      bigint NOT NULL,
  price_cents_override integer CHECK (price_cents_override >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);

-- ───────── customers (scoped per business) ─────────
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

-- ───────── recurring appointments: the series (template + rule) ─────────
-- Occurrences are materialized as ordinary rows in appointments, so the
-- no-double-booking constraint, payments and reporting work unchanged.
CREATE TABLE appointment_series (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id      bigint      NOT NULL,
  practitioner_id  bigint      NOT NULL,
  service_id       bigint      NOT NULL,
  customer_id      bigint      NOT NULL,

  -- recurrence rule (local wall-clock time in businesses.timezone)
  frequency        text        NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_n       smallint    NOT NULL DEFAULT 1 CHECK (interval_n > 0),   -- every N days/weeks/months
  weekdays         smallint[]  CHECK (weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),  -- weekly only; 0 = Sunday
  starts_on        date        NOT NULL,
  start_time       time        NOT NULL,
  until_on         date,                                  -- end date (inclusive), or ...
  max_occurrences  integer     CHECK (max_occurrences > 0),  -- ... a count; NULL for both = open-ended

  -- template copied onto each occurrence
  duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
  price_cents      integer     NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  notes            text,

  materialized_through date    NOT NULL,                  -- generator has created occurrences up to here
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','cancelled')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,

  UNIQUE (business_id, id),
  CHECK (until_on IS NULL OR max_occurrences IS NULL),    -- one end condition at most
  CHECK (until_on IS NULL OR until_on >= starts_on),
  CHECK (deposit_cents <= price_cents),
  CHECK (frequency = 'weekly' OR weekdays IS NULL),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

-- ───────── appointments ─────────
CREATE TABLE appointments (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     bigint      NOT NULL,
  practitioner_id bigint      NOT NULL,
  service_id      bigint      NOT NULL,
  customer_id     bigint      NOT NULL,
  series_id       bigint,                  -- NULL = one-off booking
  original_starts_at timestamptz,          -- the slot the rule generated (stays put if this one is moved)
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          text        NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
  price_cents     integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents   integer     NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  notes           text,
  cancelled_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),
  CHECK ((series_id IS NULL) = (original_starts_at IS NULL)),
  UNIQUE (business_id, id),
  UNIQUE (series_id, original_starts_at),   -- NOT partial: lets the generator see deleted/cancelled slots and skip them

  -- tenant-safe FKs: every referenced row must belong to the same business
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),

  -- a practitioner cannot be double-booked (soft-deleted rows don't block the slot)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

-- ───────── payments (append-only ledger: charges and refunds) ─────────
CREATE TABLE payments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id        bigint      NOT NULL,
  appointment_id     bigint      NOT NULL,
  kind               text        NOT NULL CHECK (kind IN ('deposit','balance','refund')),
  refund_of_id       bigint,                                -- set only when kind = 'refund'
  amount_cents       integer     NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)     NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text        NOT NULL,                  -- e.g. 'stripe'
  provider_ref       text,                                  -- charge / refund id at the provider
  idempotency_key    text        NOT NULL,
  failure_reason     text,
  refund_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,                           -- admin-only; see rationale

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refund_of_id)   REFERENCES payments(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),                    -- deliberately NOT partial
  UNIQUE (provider, provider_ref),                          -- deliberately NOT partial
  CHECK ((kind = 'refund') = (refund_of_id IS NOT NULL))
);

-- Per-appointment money summary (live, succeeded rows only)
CREATE VIEW appointment_balances AS
SELECT a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents                                                        AS deposit_due_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind <> 'refund'), 0)     AS paid_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind =  'refund'), 0)     AS refunded_cents,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind <> 'refund'), 0)
         - COALESCE(SUM(p.amount_cents) FILTER (WHERE p.kind = 'refund'), 0)  AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id
                    AND p.status = 'succeeded' AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.id;

-- ───────── audit log (append-only) ─────────
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint      NOT NULL,       -- no FK: history must outlive the business row
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  table_name     text        NOT NULL,
  record_id      text        NOT NULL,       -- PK value(s), ':'-joined for composite keys
  action         text        NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  changed_fields text[],                     -- column names that changed (updates only)
  old_data       jsonb,
  new_data       jsonb,
  actor_type     text,                       -- 'practitioner' | 'customer' | 'system' | 'api' ...
  actor_id       bigint,
  request_id     text,                       -- correlate with app logs
  txid           bigint      NOT NULL DEFAULT txid_current()
);

-- ───────── indexes (everything except uniqueness constraints) ─────────
-- Partial on  deleted_at IS NULL  unless noted, so soft-deleted rows cost nothing.
-- Already provided by constraints: PKs, UNIQUE (business_id, id), the live-email
-- unique indexes, payments (provider, provider_ref) / idempotency key, series
-- (series_id, original_starts_at), and the appointments EXCLUDE gist index.

-- Calendar: one practitioner's appointments in a date range
CREATE INDEX appt_practitioner_time ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
-- Calendar: whole-business day / week view
CREATE INDEX appt_business_time ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
-- Customer history and "next appointment"
CREATE INDEX appt_customer_time ON appointments (customer_id, starts_at DESC)
  WHERE deleted_at IS NULL;
-- Reporting: bookings per service
CREATE INDEX appt_service_time ON appointments (service_id, starts_at)
  WHERE deleted_at IS NULL;
-- All occurrences of a series
CREATE INDEX appt_series_time ON appointments (series_id, starts_at)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL;
-- Sweeper: expire unpaid pending holds
CREATE INDEX appt_pending_holds ON appointments (created_at)
  WHERE status = 'pending' AND deleted_at IS NULL;

-- Series generator work queue (runs across tenants, so no business_id prefix)
CREATE INDEX series_generator_queue ON appointment_series (materialized_through)
  WHERE status = 'active' AND deleted_at IS NULL;
-- A customer's standing bookings
CREATE INDEX series_customer ON appointment_series (customer_id)
  WHERE deleted_at IS NULL;

-- Availability: weekly hours and time off for a practitioner
CREATE INDEX hours_practitioner_day ON practitioner_working_hours (practitioner_id, weekday)
  WHERE deleted_at IS NULL;
CREATE INDEX timeoff_overlap ON practitioner_time_off USING gist (practitioner_id, period)
  WHERE deleted_at IS NULL;
-- Who can perform a service (reverse of the PK)
CREATE INDEX pservices_by_service ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;

-- Booking-page lists
CREATE INDEX practitioners_active ON practitioners (business_id)
  WHERE deleted_at IS NULL AND is_active;
CREATE INDEX services_active ON services (business_id)
  WHERE deleted_at IS NULL AND is_active;

-- Customer search: by phone (email is covered by its unique index), by name
CREATE INDEX customers_phone ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;
CREATE INDEX customers_name_trgm ON customers USING gin (full_name gin_trgm_ops)
  WHERE deleted_at IS NULL;

-- Payments: per appointment, refunds of a charge, recent activity, reconciliation
CREATE INDEX payments_appointment ON payments (appointment_id)
  WHERE deleted_at IS NULL;
CREATE INDEX payments_refunds ON payments (refund_of_id)
  WHERE refund_of_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX payments_business_time ON payments (business_id, created_at)
  WHERE deleted_at IS NULL;
CREATE INDEX payments_pending ON payments (created_at)
  WHERE status = 'pending' AND deleted_at IS NULL;

-- Audit log (not partial: it has no deleted_at)
CREATE INDEX audit_record ON audit_log (business_id, table_name, record_id, occurred_at DESC);
CREATE INDEX audit_time   ON audit_log (business_id, occurred_at DESC);
CREATE INDEX audit_actor  ON audit_log (business_id, actor_type, actor_id, occurred_at DESC)
  WHERE actor_id IS NOT NULL;

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_j   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  new_j   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  row_j   jsonb := COALESCE(new_j, old_j);
  pk_col  text;
  pk_vals text[] := '{}';
  act     text;
  changed text[];
BEGIN
  FOREACH pk_col IN ARRAY TG_ARGV LOOP            -- trigger args = PK column names
    pk_vals := pk_vals || (row_j ->> pk_col);
  END LOOP;

  IF TG_OP = 'UPDATE' THEN
    IF old_j = new_j THEN RETURN NULL; END IF;     -- skip no-op updates
    act := CASE
      WHEN old_j->>'deleted_at' IS NULL     AND new_j->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN old_j->>'deleted_at' IS NOT NULL AND new_j->>'deleted_at' IS NULL     THEN 'restore'
      ELSE 'update' END;
    SELECT array_agg(n.key ORDER BY n.key) INTO changed
    FROM jsonb_each(new_j) AS n(key, value)
    WHERE old_j -> n.key IS DISTINCT FROM n.value;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, record_id, action, changed_fields,
                         old_data, new_data, actor_type, actor_id, request_id)
  VALUES (
    (CASE WHEN TG_TABLE_NAME = 'businesses' THEN row_j->>'id' ELSE row_j->>'business_id' END)::bigint,
    TG_TABLE_NAME, array_to_string(pk_vals, ':'), act, changed, old_j, new_j,
    current_setting('app.actor_type', true),
    NULLIF(current_setting('app.actor_id', true), '')::bigint,
    current_setting('app.request_id', true)
  );
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioner_working_hours',
    'practitioner_time_off','services','customers','appointment_series','appointments','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change(''id'')', t);
  END LOOP;
END $$;

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('practitioner_id','service_id');

-- ───────── row-level security: enforce tenant isolation ─────────
-- The app sets the tenant per transaction:  SET LOCAL app.business_id = '42';
-- (and optionally app.actor_type / app.actor_id / app.request_id for the audit log)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','practitioner_time_off','services','practitioner_services',
    'customers','appointment_series','appointments','payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING      (business_id = current_setting('app.business_id')::bigint)
      WITH CHECK (business_id = current_setting('app.business_id')::bigint)$p$, t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING      (id = current_setting('app.business_id')::bigint)
  WITH CHECK (id = current_setting('app.business_id')::bigint);

-- audit_log: tenants can read and append, never update or delete (no such policies exist)
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read   ON audit_log FOR SELECT
  USING      (business_id = current_setting('app.business_id')::bigint);
CREATE POLICY audit_append ON audit_log FOR INSERT
  WITH CHECK (business_id = current_setting('app.business_id')::bigint);
-- GRANT SELECT, INSERT ON audit_log TO app_role;   -- no UPDATE / DELETE / TRUNCATE

-- appointment_balances: security_invoker so the view obeys the caller's RLS
ALTER VIEW appointment_balances SET (security_invoker = true);
```

## Indexes

| Query pattern | Index | Notes |
|---|---|---|
| Is this practitioner free at time T? | appointments `EXCLUDE` gist index | Serves the overlap check in the same statement as the insert. Only matches live `pending`/`confirmed` rows. |
| Practitioner calendar for a date range | `appt_practitioner_time` | Range scan on `(practitioner_id, starts_at)`, so it returns rows already sorted. |
| Business-wide day or week view | `appt_business_time` | |
| Customer history, next appointment | `appt_customer_time` | `DESC` order makes "latest N" a short scan. |
| Bookings per service (reports) | `appt_service_time` | |
| Series occurrences, "cancel following" | `appt_series_time` | |
| Expire unpaid deposit holds | `appt_pending_holds` | Tiny, since it holds only pending rows. |
| Series generator: what needs extending? | `series_generator_queue` | Tiny, since it holds only active series. |
| Practitioner weekly hours and time off | `hours_practitioner_day`, `timeoff_overlap` | Time-off overlap uses gist on the range. |
| Which practitioners offer a service | `pservices_by_service` | The PK covers the other direction. |
| Booking-page lists | `practitioners_active`, `services_active` | |
| Customer lookup by email, phone, name | live-email unique index, `customers_phone`, `customers_name_trgm` | Trigram index supports `ILIKE '%ann%'` and `%` similarity. |
| Payments for an appointment, refunds of a charge | `payments_appointment`, `payments_refunds` | |
| Webhook lookup by provider reference | `(provider, provider_ref)` unique | |
| Finance: recent payments, stuck pending | `payments_business_time`, `payments_pending` | |
| History of one record, activity feed, "what did X do" | `audit_record`, `audit_time`, `audit_actor` | |

## Rationale

- **Multi-tenant by `business_id` on every table.** `businesses` is the tenant root (its `id` is the tenant key). Every other table carries `business_id`: practitioners, working hours, time off, services, practitioner_services, customers, appointment_series, appointments, payments and the audit log. Each parent has `UNIQUE (business_id, id)`, and every child references it with a composite foreign key `(business_id, x_id)`. The database rejects any row that links to another business's data, including a refund pointing at another business's payment.
- **Row-level security as the second layer.** Every table has a `tenant_isolation` policy keyed on `current_setting('app.business_id')`. The app sets it per transaction with `SET LOCAL`. `FORCE ROW LEVEL SECURITY` applies it to the table owner too. A forgotten `WHERE business_id = …` then returns nothing instead of leaking data. Run the app as a role without `BYPASSRLS` and not a superuser. Keep migrations and admin jobs on a separate role. If `app.business_id` is unset the policy raises an error, which fails safe. Use `current_setting('app.business_id', true)` if you prefer it to return no rows.
- **Soft deletes via `deleted_at` on every table.** NULL means live, and a timestamp says when it was deleted. It is separate from `is_active` (a business toggle, such as a service paused for the season) and from `status = 'cancelled'` (a booking outcome). Restoring is setting it back to NULL. IDs are never reused, so the composite-FK targets `UNIQUE (business_id, id)` stay unconditional.
- **Uniqueness only applies to live rows.** Emails and business slugs are `UNIQUE … WHERE deleted_at IS NULL` indexes, so you can delete a customer and create a new one with the same email. The no-overlap constraint on appointments also ignores soft-deleted rows, so a deleted booking frees its slot. `practitioner_services` keeps its primary key, so re-assigning a soft-deleted link is an upsert that clears `deleted_at`.
- **Exceptions: payment idempotency keys and provider refs stay unconditionally unique.** A deleted payment row must never let the same charge be recorded twice.
- **Soft deletes do not cascade.** `ON DELETE CASCADE` only fires on a real `DELETE`. Soft-deleting a customer or practitioner doesn't touch their appointments. Do the child updates in the same transaction, or add a trigger if you want it automatic. Queries must filter `deleted_at IS NULL`. Every index is partial on it, so this is cheap, and you can wrap hot tables in `security_invoker` views if you don't trust call sites to remember.
- **Payments are the one table where soft delete is risky.** `payments.deleted_at` exists for completeness, but it removes a row from `appointment_balances`, which changes what a customer owes. Restrict it to an admin role. Corrections are normally a new refund row, not a deletion.
- **Audit log is written by triggers, not app code.** A single `audit_row_change()` trigger on every business table writes one `audit_log` row per change. It records old and new row as `jsonb`, the changed column names, and an action of `insert`, `update`, `soft_delete`, `restore` or `delete`. Soft deletes and restores are labelled by watching `deleted_at` flip. No-op updates are skipped. Because it is a trigger, nothing that touches the database directly (scripts, migrations, console sessions) can skip it.
- **Who did it.** The app sets `app.actor_type`, `app.actor_id` and `app.request_id` with `SET LOCAL` next to `app.business_id`. If they are unset, those columns are NULL, so system and manual changes still get logged. `txid` groups every row changed in one transaction.
- **The audit log is append-only.** Its RLS has only SELECT and INSERT policies, so tenants can't update or delete entries, even with `FORCE` applied. Grant the app role only `SELECT, INSERT`. `audit_log.business_id` has no foreign key, so hard-deleting a business doesn't erase its history.
- **Audit caveats.** The log stores full row copies, which include customer names, emails and notes. Erasure requests (GDPR and similar) must cover it. It will also be your biggest table. Plan to partition it by month on `occurred_at` and drop old partitions for retention, since row deletes are blocked. Reads of data are not logged, only changes.
- **Recurring appointments: a series row plus real occurrence rows.** `appointment_series` holds the rule (frequency, interval, weekdays, start date and local time, an optional end date or count) and a template (service, practitioner, customer, duration, price). A generator job creates ordinary `appointments` rows, linked by `series_id`, and moves `materialized_through` forward. Open-ended series are only materialized a rolling window ahead, for example 90 days. Because occurrences are normal rows, the double-booking constraint, payments, soft deletes, audit and reporting all work with no special cases.
- **Local time, not fixed instants.** The rule stores `start_time` as wall-clock time in `businesses.timezone`, so a 9:00 weekly slot stays at 9:00 across DST. The generator converts each date to a `timestamptz`.
- **Editing one occurrence.** Update or cancel that appointment row. `original_starts_at` records the slot the rule produced, so the generator can tell it already exists even after it has moved. `UNIQUE (series_id, original_starts_at)` is deliberately not partial, so a cancelled or deleted occurrence is never regenerated.
- **Editing "this and all following".** Set `until_on` on the old series to the day before, then create a new series starting at the change. Future occurrences already generated from the old series are soft-deleted or updated in the same transaction. Cancelling the whole series sets `status = 'cancelled'` and does the same for its future occurrences. Soft deletes don't cascade, so that is app code.
- **Conflicts at generation time.** An occurrence that overlaps another booking fails the exclusion constraint. Insert with `ON CONFLICT DO NOTHING` and report the skipped dates to the user, or the series would stall on its first clash. A skipped date is retried only if the generator treats it as missing, so decide whether it should be.
- **Not enforced by a constraint:** that an appointment's practitioner, service and customer match its series. Moving a single occurrence to another practitioner is allowed on purpose. The price and deposit are copied per occurrence, so later edits to the series template affect only occurrences not yet generated.
- **Deposits for series.** Each occurrence carries its own deposit and payments, so the first one can be paid up front and the rest as they come due. Whether to charge a series deposit once or per occurrence is app policy.
- **Index choices.** Every index is partial on `deleted_at IS NULL`, so soft-deleted rows don't bloat them. Small partial indexes (pending holds, active series, pending payments) are cheap and keep the sweeper jobs fast. Multi-tenant queries are filtered by RLS on `business_id`. Indexes lead with a selective id such as `practitioner_id` or `customer_id` where one is always in the query, and with `business_id` for tenant-wide views.
- **Index caveats.** Partial indexes can't serve foreign-key checks, which don't carry the `deleted_at` predicate. Hard deletes are rare, and a business-level cascade is an offline operation, so that is acceptable. If you run frequent hard deletes of customers or practitioners, add plain indexes on the referencing columns. Each index adds write cost, so keep the set you use and drop any that `pg_stat_user_indexes` shows as unused after a few weeks. The audit log is write-heavy, so keep its indexes few.
- **No double-booking in the DB.** The `EXCLUDE USING gist` constraint on `(practitioner_id, time range)` stops race conditions that app-level checks miss. It only applies to live `pending` and `confirmed` rows, so cancelled or deleted slots are free again. The half-open range `[)` allows back-to-back appointments.
- **`timestamptz` for instants, `time` for working hours.** Appointments are stored as absolute instants. Weekly hours are local wall-clock times, interpreted in `businesses.timezone` so they stay correct across DST.
- **Price snapshot and stored `ends_at`.** `appointments.price_cents` freezes the price when booked, so later service edits don't change history. `ends_at` is stored rather than derived, so changing a service's duration doesn't move existing bookings.
- **Money as integer cents** plus a currency on the business, which avoids float rounding.
- **`practitioner_services` join table** is many-to-many, with an optional per-practitioner price override.
- **Customers are per-business**, which keeps tenant data isolated and simple. If you later want cross-business accounts, add a `users` table and a nullable `customers.user_id`.
- **Foreign keys from appointments have no cascade**, so a hard delete of a practitioner with bookings fails. Use the soft delete.
- **Text + CHECK instead of enums** for `status`, `role` and `kind`. It is easier to migrate when values change.
- **`citext` emails** give case-insensitive uniqueness.
- **Payments are an append-only ledger.** A deposit, a balance payment and a refund are each a row in `payments`. A refund is its own row pointing at the original charge through `refund_of_id`, so partial and multiple refunds work and nothing is edited after the fact. A CHECK ties `kind = 'refund'` to `refund_of_id` being set.
- **Deposits.** `services.deposit_cents` is the default. The amount due is copied to `appointments.deposit_cents` at booking, like the price, so later edits don't change it. The app can hold an appointment as `pending` until a deposit payment succeeds.
- **Idempotency and provider IDs.** `(business_id, idempotency_key)` and `(provider, provider_ref)` are unique, so retries and duplicate webhooks can't double-charge or double-record.
- **Balances are derived.** The `appointment_balances` view computes paid, refunded and net from live, succeeded rows, so there is no stored total to drift out of sync.
- **Not enforced by a constraint:** that refunds don't exceed the original charge, and that a refund's appointment and currency match its parent. Cross-row rules like these need a trigger or a transactional check that locks the parent payment row. Do this before going live.
- **Refund policy lives in the app.** Whether a cancellation refunds the deposit, and when, is business logic. The schema only records what happened.
- **Left out for brevity:** reminders and notifications, multi-location businesses and auth and users. If practitioners can log in, add a `users` table. Practitioners who work for several businesses would also need a membership table.

## Changelog

1. **Initial schema:** businesses, staff, services, customers, appointments, with a no-double-booking constraint.
2. **Payments:** a `payments` ledger for deposits, balance payments and refunds, deposit columns on services and appointments, and the `appointment_balances` view.
3. **Customer tagging:** added `tags` and `customer_tags`. **Removed in change 7, so it is no longer in the design.**
4. **Multi-tenant:** `business_id` on every table, composite tenant-safe foreign keys, and row-level security.
5. **Rename:** `staff` became `practitioners` everywhere, including the child tables, `practitioner_id` columns and the role value.
6. **Soft deletes and audit log:** `deleted_at` on every table, live-only unique indexes, and trigger-based `audit_log`.
7. **Tagging removed:** dropped `tags`, `customer_tags` and every reference to them.
8. **Recurring appointments:** `appointment_series` plus `series_id` and `original_starts_at` on appointments.
9. **Indexes:** a consolidated, named index block and the query-pattern table.
