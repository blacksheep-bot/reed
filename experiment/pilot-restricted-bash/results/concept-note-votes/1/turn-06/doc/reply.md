# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` and a nullable `deleted_at timestamptz` (soft delete) on every table (both omitted below for brevity unless relevant). Money is integer minor units. Every change is recorded in `audit_log` by trigger.

Tenancy rule: every table except `businesses` (the tenant root) has `business_id uuid not null references businesses`. Each parent table (`practitioners`, `services`, `customers`, `tags`, `appointments`, `payments`) is unique on (`id`, `business_id`), and every child references its parents with composite FKs that include `business_id`, so a row can never point at another business's data. Put `business_id` first in indexes and in uniqueness constraints. Optionally add row-level security per table, e.g. `using (business_id = current_setting('app.business_id')::uuid)`, with the app setting it per request.

Extensions: `btree_gist` (for the double-booking constraint), `citext` (case-insensitive email).

## businesses and practitioners

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | not null |
| slug | citext | unique, used in public booking URLs |
| timezone | text | not null, IANA name e.g. `Europe/London` |
| currency | char(3) | not null, ISO 4217 |
| email | citext | |
| phone | text | |
| is_active | boolean | not null default true |

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| is_bookable | boolean | not null default true |
| deleted_at | timestamptz | soft delete |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | not null, composite FK (`practitioner_id`, `business_id`) to practitioners |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |

## services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | not null default 0, cleanup time after |
| price_cents | integer | check >= 0 |
| is_active | boolean | not null default true |

**practitioner_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | composite FK (`practitioner_id`, `business_id`) to practitioners |
| service_id | uuid | composite FK (`service_id`, `business_id`) to services |
| price_cents_override | integer | nullable |

PK is (`practitioner_id`, `service_id`). The composite FKs guarantee both sides belong to the same business.

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business where not null |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | not null default false |
| deleted_at | timestamptz | soft delete / anonymisation |

## customer tags

Tags are defined per business and attached to customers through a join table, so a business can rename or recolour a tag in one place.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | citext | not null, case-insensitive, unique per business |
| color | text | optional, e.g. `#ff8800` |
| description | text | |
| deleted_at | timestamptz | soft delete |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | uuid | FK customers, not null |
| tag_id | uuid | FK tags, not null |
| business_id | uuid | not null, denormalised for tenant safety |
| tagged_by | uuid | FK practitioners, nullable |
| created_at | timestamptz | not null default now() |

PK is (`customer_id`, `tag_id`).

```sql
alter table tags add constraint tags_name_uq unique (business_id, name);
alter table tags add constraint tags_id_business_uq unique (id, business_id);

-- customers needs unique (id, business_id) as well (see appointments)
alter table customer_tags
  add foreign key (customer_id, business_id) references customers (id, business_id),
  add foreign key (tag_id, business_id) references tags (id, business_id);

-- "all customers with tag X"
create index customer_tags_tag_idx on customer_tags (tag_id, customer_id);
```

Composite FKs mean a customer can't be given another business's tag. Deleting a tag is a soft delete, and the app hides soft-deleted tags. Removing a tag from a customer soft-deletes the `customer_tags` row, and its PK becomes a surrogate `id` (see soft deletes). Hard-deleting a tag (purge) cascades to its `customer_tags` rows.

## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | FK practitioners, not null |
| service_id | uuid | FK services, not null |
| customer_id | uuid | FK customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | snapshot of price at booking time |
| customer_notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |

Prevent double-booking a practitioner at the database level:

```sql
alter table appointments add constraint no_practitioner_overlap
  exclude using gist (
    practitioner_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('booked') and deleted_at is null);
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at desc)`.

Tenant safety: `practitioners`, `services`, `customers` are unique on (`id`, `business_id`), and `appointments` uses composite FKs to them so a row can't reference another business's practitioner, service or customer. `appointments` is itself unique on (`id`, `business_id`) so `payments` can reference it the same way, as can `payments.refund_of_id` to `payments (id, business_id)`.

## payments (deposits and refunds)

One ledger table: every money movement is an immutable row. A deposit is a `charge`, a refund is a `refund` row pointing at the charge it reverses. Balances are derived, never stored.

**payments**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| appointment_id | uuid | FK appointments, not null |
| customer_id | uuid | FK customers, not null |
| kind | text | check in (`deposit`,`balance`,`refund`) |
| refund_of_id | uuid | FK payments, required when `kind = 'refund'`, null otherwise |
| amount_cents | integer | check > 0, always positive; `kind` gives the direction |
| currency | char(3) | not null, must match `businesses.currency` |
| status | text | check in (`pending`,`succeeded`,`failed`) |
| provider | text | e.g. `stripe` |
| provider_payment_id | text | processor's charge/refund id |
| idempotency_key | text | unique, prevents duplicate charges/refunds on retry |
| refund_reason | text | |
| failure_reason | text | |

Constraints:

```sql
alter table payments add constraint refund_link check (
  (kind = 'refund') = (refund_of_id is not null)
);
create unique index payments_provider_id_uq
  on payments (provider, provider_payment_id) where provider_payment_id is not null;
create index payments_appointment_idx on payments (appointment_id);
```

Add to **services**: `deposit_cents integer not null default 0 check (deposit_cents >= 0)`. Snapshot it on **appointments** as `deposit_cents` (like `price_cents`), so later service edits don't change what was owed.

Refund cap: total succeeded refunds against a charge must not exceed that charge. Enforce in a transaction that locks the charge row (`select ... for update`) before inserting the refund, or with a constraint trigger.

Derived amounts:

```sql
select
  sum(amount_cents) filter (where kind in ('deposit','balance') and status = 'succeeded') as paid_cents,
  sum(amount_cents) filter (where kind = 'refund' and status = 'succeeded') as refunded_cents
from payments where appointment_id = $1;
```

Refund policy (for example, full refund if cancelled 24h or more before `starts_at`) lives in application code. The table only records what happened.

## soft deletes (every table)

Every table, including `businesses`, both join tables and `payments`, has `deleted_at timestamptz` (null = live). Like `created_at`, it is omitted from the other tables above for brevity. `practitioners`, `customers` and `tags` already showed it. `is_active` and `is_bookable` stay: they mean "temporarily off", `deleted_at` means "removed".

```sql
-- applied to all tables (businesses, practitioners, practitioner_working_hours, services,
-- practitioner_services, customers, tags, customer_tags, appointments, payments)
alter table customers add column deleted_at timestamptz;
```

Rules that make it work:

- **Uniqueness only among live rows.** Business-rule uniques become partial: `unique (business_id, email) where deleted_at is null`, same for `businesses.slug`, `practitioners.email`, `customers.email`, `tags (business_id, name)`. The PKs of `practitioner_services` and `customer_tags` are (`practitioner_id`, `service_id`) and (`customer_id`, `tag_id`), so re-adding a removed link would collide. Give those tables a surrogate `id` PK plus a partial unique index on the pair `where deleted_at is null`. Keep `unique (id, business_id)` (the composite FK target), `idempotency_key` and `(provider, provider_payment_id)` unconditional.
- **No cascade.** Postgres FKs ignore `deleted_at`. Soft-deleting a parent does not touch children, so the app (or a trigger) must cascade it where wanted: a business takes its practitioners, services, customers and appointments with it, and a customer takes its `customer_tags`. Past appointments keep pointing at soft-deleted practitioners, services and customers, so history still renders.
- **Double-booking constraint:** add `and deleted_at is null` to the exclusion constraint's `where`, so a deleted appointment frees the slot.
- **Payments are the exception in practice.** A `succeeded` row must never be deleted, since it is money history. A trigger rejects setting `deleted_at` on a succeeded payment. `pending` and `failed` rows may be hidden. The derived-amounts query is unaffected.
- **Reading live data:** the app must always filter. To make that hard to forget, expose views (`create view live_customers as select * from customers where deleted_at is null`) or add `deleted_at is null` to the RLS policy. Add `where deleted_at is null` to hot-path indexes such as `(business_id, starts_at)`.
- **Restore** is `update ... set deleted_at = null`, and fails if it would break a partial unique index. The app then reports the conflict.
- **Purge:** a scheduled job hard-deletes rows soft-deleted longer than the retention period (say 90 days), children first. Erasure requests for customers still use anonymisation (see the audit log for PII).

## audit log

One append-only table, filled by a row-level trigger on every table above, so nothing the app does can skip it.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint | PK, generated always as identity |
| occurred_at | timestamptz | not null default now() |
| business_id | uuid | not null; for `businesses` rows it is the row's own id. No FK, so entries outlive purged tenants |
| table_name | text | not null |
| row_pk | jsonb | not null, e.g. `{"id": "..."}` |
| action | text | check in (`insert`,`update`,`soft_delete`,`restore`,`hard_delete`) |
| changed_columns | text[] | for updates, which columns changed |
| old_data | jsonb | row before, null on insert |
| new_data | jsonb | row after, null on hard delete |
| actor_type | text | check in (`practitioner`,`customer`,`system`,`webhook`) |
| actor_id | uuid | nullable, the practitioner or customer |
| request_id | text | ties together all changes from one request |

The app sets context at the start of each transaction: `select set_config('app.actor_type', 'practitioner', true), set_config('app.actor_id', $1, true), set_config('app.request_id', $2, true);`. Unset means `system`.

```sql
create function audit_trigger() returns trigger language plpgsql as $$
declare
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_action text;
  v_changed text[];
begin
  if tg_op = 'INSERT' then v_action := 'insert';
  elsif tg_op = 'DELETE' then v_action := 'hard_delete';
  elsif old.deleted_at is null and new.deleted_at is not null then v_action := 'soft_delete';
  elsif old.deleted_at is not null and new.deleted_at is null then v_action := 'restore';
  else v_action := 'update';
  end if;

  if tg_op = 'UPDATE' then
    select array_agg(n.key) into v_changed
    from jsonb_each(v_new) n
    where v_old -> n.key is distinct from n.value and n.key <> 'updated_at';
    if v_changed is null then return null; end if;  -- no-op update
  end if;

  insert into audit_log (business_id, table_name, row_pk, action, changed_columns,
                         old_data, new_data, actor_type, actor_id, request_id)
  values (
    coalesce((v_row ->> 'business_id')::uuid, (v_row ->> 'id')::uuid),
    tg_table_name,
    (select jsonb_object_agg(k, v_row -> k) from unnest(tg_argv) k),  -- pk columns
    v_action, v_changed, v_old, v_new,
    coalesce(nullif(current_setting('app.actor_type', true), ''), 'system'),
    nullif(current_setting('app.actor_id', true), '')::uuid,
    nullif(current_setting('app.request_id', true), '')
  );
  return null;
end $$;

create trigger customers_audit after insert or update or delete on customers
  for each row execute function audit_trigger('id');
-- repeat for every table (join tables use their surrogate id, see soft deletes)

-- append-only
revoke update, delete, truncate on audit_log from app_role;
create index audit_log_row_idx on audit_log (business_id, table_name, occurred_at desc);
create index audit_log_actor_idx on audit_log (business_id, actor_id, occurred_at desc);
```

Notes:

- **PII:** `old_data`/`new_data` copy customer name, email and phone, which conflicts with erasure. Either drop those keys in the trigger for `customers` (log only `changed_columns`), or have the anonymisation routine also scrub that customer's audit rows. Decide before launch.
- **Volume:** partition `audit_log` by month on `occurred_at` and detach old partitions to cold storage. `payments` and `appointments` give the most rows.
- **Scope:** `audit_log` itself is not audited. Changes made through direct DB access bypass the app context (actor shows as `system`) but are still logged by the trigger.
- **History lookup:** "who cancelled this appointment" is `select * from audit_log where table_name = 'appointments' and row_pk = '{"id": "<id>"}' order by id`.

## Rationale

- **Overlap exclusion constraint:** a gist exclusion on `practitioner_id` plus a time range makes double-booking impossible even under concurrent requests. App-level checks alone race. Cancelled and no-show rows are excluded so slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC. Working hours are local `time` values, interpreted in `businesses.timezone`, so DST changes behave correctly.
- **Stored `ends_at`:** it is derived from service duration at booking time. If a service's duration changes later, existing appointments keep their original length. `price_cents` is snapshotted for the same reason.
- **Customers per business:** the same person at two businesses is two rows. This keeps tenant isolation simple and avoids sharing personal data across businesses. A global identity table can be added later.
- **`practitioner_services` join table:** it models which practitioners perform which services, with optional per-practitioner pricing.
- **Soft deletes everywhere:** one nullable `deleted_at` per table keeps history intact and deletes reversible. The cost is partial uniqueness and manual parent-child cascades. Use anonymisation for erasure requests.
- **Trigger-based audit log:** triggers catch every write regardless of code path, and actor context comes from per-transaction settings. Soft delete and restore are distinct actions so they are easy to query.
- **`text` plus check constraints instead of enums:** easier to evolve than Postgres enum types.
- **Append-only payment ledger:** refunds are separate rows linked to the original charge, so partial and multiple refunds work and history is auditable. The unique `idempotency_key` and provider id guard against double charges and duplicate webhooks.
- **Deliberately left out:** time off and holidays (add a `practitioner_time_off` table with a range type), multi-service or group appointments (add an `appointment_items` table), reminders, and auth or user accounts for practitioners.
