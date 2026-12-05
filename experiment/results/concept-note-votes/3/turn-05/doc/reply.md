# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a business. `businesses` is the tenant root, and all other tables carry `business_id NOT NULL` with row-level security enforcing it. Tables: `businesses`, `practitioners`, `services`, `practitioners_services`, `practitioners_working_hours`, `customers`, `appointments`, plus `payments`, `refunds`, `tags`, `customer_tags`.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```

## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | `default gen_random_uuid()` |
| name | text NOT NULL | |
| slug | citext NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz NOT NULL | `default now()` |
| deleted_at | timestamptz | soft delete |

## practitioners, services, practitioners_services, practitioners_working_hours

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in ('owner','manager','provider') |
| is_active | boolean NOT NULL | default true |
| created_at | timestamptz NOT NULL | |
| | | UNIQUE (business_id, id) for composite FKs |

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, CHECK >= 0 |
| price_cents | integer NOT NULL | CHECK >= 0 |
| deposit_cents | integer NOT NULL | default 0, CHECK between 0 and price_cents; deposit required to book |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |

**practitioners_services** (which practitioners can perform which service)

| Column | Type | Notes |
|---|---|---|
| practitioner_id | uuid NOT NULL | PK (practitioner_id, service_id) |
| service_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to practitioners and services |

**practitioners_working_hours**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id, practitioner_id | uuid NOT NULL | composite FK to practitioners |
| weekday | smallint NOT NULL | CHECK 0–6 (0 = Sunday) |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

## customers and appointments

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| created_at | timestamptz NOT NULL | |

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) for composite FKs from payments |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK → services |
| customer_id | uuid NOT NULL | composite FK → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at |
| status | text NOT NULL | CHECK in ('pending','confirmed','completed','cancelled','no_show'); default 'confirmed' |
| price_cents | integer NOT NULL | snapshot of price at booking time |
| deposit_cents | integer NOT NULL | snapshot of required deposit |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL | |

Key constraint and indexes:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC);
```

## payments and refunds

Deposits are taken when booking. `services.deposit_cents` sets the amount, and `appointments.deposit_cents` snapshots it. Money movement is kept in two tables. Neither is overwritten after settling: a refund is a new row.

**payments** (money taken from a customer)

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| appointment_id | uuid NOT NULL | composite FK (business_id, appointment_id) → appointments |
| customer_id | uuid NOT NULL | composite FK → customers |
| kind | text NOT NULL | CHECK in ('deposit','balance'); default 'deposit' |
| amount_cents | integer NOT NULL | CHECK > 0 |
| currency | char(3) NOT NULL | |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed','cancelled') |
| provider | text NOT NULL | e.g. `stripe` |
| provider_payment_id | text NOT NULL | UNIQUE (provider, provider_payment_id) |
| idempotency_key | text | UNIQUE (business_id, idempotency_key) |
| paid_at | timestamptz | set when status becomes succeeded |
| created_at / updated_at | timestamptz NOT NULL | |

**refunds**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| payment_id | uuid NOT NULL | composite FK (business_id, payment_id) → payments |
| amount_cents | integer NOT NULL | CHECK > 0; partial refunds allowed |
| reason | text | e.g. cancelled by customer, cancelled by business |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed') |
| provider_refund_id | text | UNIQUE (provider_refund_id) where not null |
| created_by | uuid | practitioner who issued it; composite FK → practitioners |
| created_at / processed_at | timestamptz | |

A refund can't exceed what was paid. A trigger checks this on insert and update, locking the payment row so concurrent refunds can't over-refund:

```sql
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  SELECT amount_cents INTO paid FROM payments
    WHERE id = NEW.payment_id AND business_id = NEW.business_id AND status = 'succeeded' FOR UPDATE;
  IF paid IS NULL THEN RAISE EXCEPTION 'payment not succeeded'; END IF;
  SELECT COALESCE(SUM(amount_cents),0) INTO refunded FROM refunds
    WHERE payment_id = NEW.payment_id AND business_id = NEW.business_id AND status IN ('pending','succeeded')
      AND id <> NEW.id;
  IF refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_total BEFORE INSERT OR UPDATE OF amount_cents, status ON refunds
  FOR EACH ROW WHEN (NEW.status IN ('pending','succeeded'))
  EXECUTE FUNCTION check_refund_total();
```

Net paid per appointment:

```sql
SELECT p.appointment_id,
       SUM(p.amount_cents) - COALESCE(SUM(r.refunded),0) AS net_cents
FROM payments p
LEFT JOIN (SELECT payment_id, SUM(amount_cents) refunded FROM refunds
           WHERE status = 'succeeded' GROUP BY payment_id) r ON r.payment_id = p.id
WHERE p.status = 'succeeded'
GROUP BY p.appointment_id;
```

Refund policy (for example, a full refund only if cancelled 24 hours or more ahead) belongs in app code. The schema records what happened.

## customer tags

Each business defines its own tags and applies them to customers (for example `VIP`, `new`, `allergy`). Tags are many-to-many.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| name | citext NOT NULL | UNIQUE (business_id, name) |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz NOT NULL | `default now()` |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | uuid NOT NULL | PK (customer_id, tag_id) |
| tag_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to customers and tags, so a customer can't get another business's tag |
| created_at | timestamptz NOT NULL | |

```sql
CREATE INDEX ON customer_tags (business_id, tag_id);  -- find customers by tag
```

Deleting a tag cascades to `customer_tags` (`ON DELETE CASCADE` on the tag FK).

## Enforcing tenant scope (row-level security)

`business_id` columns and composite FKs stop cross-tenant references. RLS stops cross-tenant reads and writes. The app sets the tenant once per transaction, and the policy filters every query:

```sql
-- app runs: SELECT set_config('app.business_id', '<uuid>', true);  -- per transaction
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['practitioners','services','practitioners_services','practitioners_working_hours',
      'customers','appointments','payments','refunds','tags','customer_tags']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (business_id = current_setting('app.business_id')::uuid)
      WITH CHECK (business_id = current_setting('app.business_id')::uuid)$p$, t);
  END LOOP;
END $$;

ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id')::uuid);
```

- The app must connect as a role that is not the table owner and lacks `BYPASSRLS`. `FORCE` covers the owner case.
- Unset `app.business_id` raises an error, so a missing tenant fails closed.
- Public booking pages look the business up by `slug` before setting the tenant. Use a `SECURITY DEFINER` function for that one lookup, or a separate narrow policy.
- Provider webhooks arrive with only `provider_payment_id`. Look the payment up through a similar definer function to get its `business_id`, then set the tenant.

## Rationale

- **Tenant isolation:** `business_id` is on every table, and child tables use composite FKs like `(business_id, practitioner_id)`. A row can't reference a practitioner, service or customer from a different business. It also makes row-level security simple.
- **No double booking in the database:** the exclusion constraint on `practitioner_id` plus a time range rejects overlapping active appointments, even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **timestamptz for instants, `time` for working hours:** appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled correctly.
- **Stored `ends_at`:** it is computed from duration (plus any buffer) at booking time. Later service edits don't move existing appointments, and range queries stay simple.
- **Price snapshot:** changing a service's price doesn't rewrite history.
- **Money as integer cents plus currency:** no float rounding.
- **UUID keys:** safe to expose in URLs and APIs. Swap to `bigint generated always as identity` if you prefer smaller indexes.
- **citext emails:** case-insensitive uniqueness without lowercasing in app code.
- **Customers per business:** the same person at two businesses gets two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need logins.
- **Payments are separate tables:** `payments` and `refunds` are append-only ledgers rather than columns on `appointments`. Partial and multiple refunds work, and each provider event keeps its own row. Money stays in integer cents, and the provider ID is unique to make webhooks idempotent.
- **Not included (add as needed):** time off and holidays (`practitioners_time_off`), reminders and notifications, service categories, multiple locations.
