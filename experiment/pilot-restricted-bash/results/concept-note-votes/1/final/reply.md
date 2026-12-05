# Postgres schema: bookings app

Multi-tenant: every row hangs off a `business`. Conventions: `uuid` primary keys (`gen_random_uuid()`), `timestamptz` for all instants, `created_at`/`updated_at timestamptz not null default now()` and a nullable `deleted_at timestamptz` (soft delete) on every table (both omitted below for brevity unless relevant). Money is integer minor units. Every change is recorded in `audit_log` by trigger.

Tenancy rule: every table except `businesses` (the tenant root) has `business_id uuid not null references businesses`. Each parent table (`practitioners`, `services`, `customers`, `appointment_series`, `appointments`, `payments`) is unique on (`id`, `business_id`), and every child references its parents with composite FKs that include `business_id`, so a row can never point at another business's data. Put `business_id` first in indexes and in uniqueness constraints. Optionally add row-level security per table, e.g. `using (business_id = current_setting('app.business_id')::uuid)`, with the app setting it per request.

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

Indexes: see the indexes section.

Tenant safety: `practitioners`, `services`, `customers` are unique on (`id`, `business_id`), and `appointments` uses composite FKs to them so a row can't reference another business's practitioner, service or customer. `appointments` is itself unique on (`id`, `business_id`) so `payments` can reference it the same way, as can `payments.refund_of_id` to `payments (id, business_id)`.

## recurring appointments

A recurring booking is an **appointment_series** (the rule) plus ordinary `appointments` rows (the occurrences), generated ahead of time. Every occurrence is a real row, so the overlap constraint, payments and the audit log work unchanged. A single occurrence can be moved or cancelled without touching the rest.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK, also unique on (`id`, `business_id`) |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | composite FK to practitioners, not null |
| service_id | uuid | composite FK to services, not null |
| customer_id | uuid | composite FK to customers, not null |
| rrule | text | RFC 5545 rule without `DTSTART`, e.g. `FREQ=WEEKLY;INTERVAL=2;BYDAY=TU` |
| starts_on | date | not null, first local date |
| start_time | time | not null, local to `businesses.timezone` |
| until_on | date | nullable, last local date; null = open-ended |
| max_occurrences | integer | nullable, check > 0; alternative to `until_on` |
| generated_through | date | not null, occurrences exist up to this local date |
| status | text | check in (`active`,`ended`), default `active` |

Check: `until_on is null or until_on >= starts_on`.

Add to **appointments**:

| Column | Type | Notes |
|---|---|---|
| series_id | uuid | nullable, composite FK (`series_id`, `business_id`) to appointment_series |
| occurrence_date | date | the local date this slot was generated for; does not change if the appointment is moved |

```sql
alter table appointments add constraint series_pair check ((series_id is null) = (occurrence_date is null));
create unique index appointments_series_occ_uq
  on appointments (series_id, occurrence_date) where series_id is not null and deleted_at is null;
```

The unique index makes generation idempotent: the job can re-run and use `on conflict do nothing`. Because `occurrence_date` is kept after a move, a moved occurrence is not regenerated.

How it works:

- **Generation:** on creation, and then in a daily job, expand the rule (in application code, with an RRULE library) from `generated_through` to a rolling horizon (say 12 weeks ahead). Each `starts_at` is the local `occurrence_date + start_time` converted with `businesses.timezone`, so the wall-clock time holds across DST. `ends_at`, `price_cents` and `deposit_cents` are snapshotted from the service at generation time, as for single bookings.
- **Conflicts:** insert occurrence by occurrence, each in its own savepoint. If the exclusion constraint rejects one, skip it and return the skipped dates to the app so the customer or staff can pick another time. A skipped date is not retried automatically.
- **Edit one occurrence:** update that appointment (time, practitioner, notes) or cancel it. The row stays linked to its series.
- **Edit this and following:** set `until_on` on the old series to the day before, cancel its future `booked` occurrences from that date, and create a new series with the new rule. History stays accurate.
- **Cancel the series:** set `status = 'ended'` and `until_on`, then cancel future `booked` occurrences. Past ones are untouched.
- **Payments:** deposits are per appointment, so each occurrence owes its own deposit. To charge one deposit for the whole series, charge it on the first occurrence only (app policy).
- **Soft delete, audit, tenancy:** `appointment_series` has `deleted_at`, the audit trigger and `business_id` like every other table. Soft-deleting a series does not cascade to its occurrences, so the app must do that.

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

Every table, including `businesses`, the join table and `payments`, has `deleted_at timestamptz` (null = live). Like `created_at`, it is omitted from the other tables above for brevity. `practitioners` and `customers` already showed it. `is_active` and `is_bookable` stay: they mean "temporarily off", `deleted_at` means "removed".

```sql
-- applied to all tables (businesses, practitioners, practitioner_working_hours, services,
-- practitioner_services, customers, appointment_series, appointments, payments)
alter table customers add column deleted_at timestamptz;
```

Rules that make it work:

- **Uniqueness only among live rows.** Business-rule uniques become partial: `unique (business_id, email) where deleted_at is null`, same for `businesses.slug`, `practitioners.email`, `customers.email`. The PK of `practitioner_services` is (`practitioner_id`, `service_id`), so re-adding a removed link would collide. Give that table a surrogate `id` PK plus a partial unique index on the pair `where deleted_at is null`. Keep `unique (id, business_id)` (the composite FK target), `idempotency_key` and `(provider, provider_payment_id)` unconditional.
- **No cascade.** Postgres FKs ignore `deleted_at`. Soft-deleting a parent does not touch children, so the app (or a trigger) must cascade it where wanted: a business takes its practitioners, services, customers and appointments with it. Past appointments keep pointing at soft-deleted practitioners, services and customers, so history still renders.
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

## indexes

Primary keys, the `unique (id, business_id)` FK targets and the uniques already listed (partial on `deleted_at is null`) are given. The indexes below serve the main query patterns. `business_id` comes first so tenant filtering is cheap, and hot-path indexes are partial on `deleted_at is null`. Postgres does not index FK columns automatically, so the child-side FK lookups are covered explicitly.

| Query pattern | Index |
|---|---|
| Calendar: a business's appointments in a date range | `appointments (business_id, starts_at) where deleted_at is null` |
| One practitioner's day or week (staff view, availability check) | `appointments (business_id, practitioner_id, starts_at) where deleted_at is null and status = 'booked'` |
| Customer history and upcoming bookings | `appointments (business_id, customer_id, starts_at desc) where deleted_at is null` |
| Double-booking guard | the `no_practitioner_overlap` GiST exclusion constraint, which also serves overlap lookups for that practitioner |
| Expand or repair a series, find its occurrences | `appointments_series_occ_uq (series_id, occurrence_date)`, already defined |
| Daily job: series needing more occurrences | `appointment_series (generated_through) where status = 'active' and deleted_at is null` |
| Weekly availability for a practitioner | `practitioner_working_hours (business_id, practitioner_id, weekday) where deleted_at is null` |
| Who can perform a service (booking flow) | `practitioner_services (business_id, service_id) where deleted_at is null`. The pair unique index covers the practitioner side |
| Service menu | `services (business_id) where deleted_at is null and is_active` |
| Customer search | email: the per-business unique. Phone: `customers (business_id, phone)`. Name: a `pg_trgm` GIN index on `name`, only if prefix or fuzzy search is needed |
| Payments for an appointment | `payments (business_id, appointment_id)` |
| Refunds against a charge (refund cap check) | `payments (refund_of_id) where refund_of_id is not null` |
| Customer payment history | `payments (business_id, customer_id, created_at desc)` |
| Reconcile or retry pending payments | `payments (created_at) where status = 'pending'` |
| Webhook lookup by processor id | `payments_provider_id_uq`, already defined |
| Purge job: rows soft-deleted past retention | `(deleted_at) where deleted_at is not null` on each table. Small, since it only holds deleted rows |
| Audit history for a row, or by actor | `audit_log_row_idx` and `audit_log_actor_idx`, already defined, per partition |

```sql
create index appointments_cal_idx   on appointments (business_id, starts_at) where deleted_at is null;
create index appointments_prac_idx  on appointments (business_id, practitioner_id, starts_at)
  where deleted_at is null and status = 'booked';
create index appointments_cust_idx  on appointments (business_id, customer_id, starts_at desc) where deleted_at is null;
create index series_due_idx         on appointment_series (generated_through)
  where status = 'active' and deleted_at is null;
create index payments_appt_idx      on payments (business_id, appointment_id);
create index payments_cust_idx      on payments (business_id, customer_id, created_at desc);
create index payments_refund_of_idx on payments (refund_of_id) where refund_of_id is not null;
create index payments_pending_idx   on payments (created_at) where status = 'pending';
```

Notes:

- `appointments` takes most reads and writes. The three appointment indexes overlap on purpose, since each serves a different screen. Drop one if `pg_stat_user_indexes` shows it unused.
- Index `service_id` on `appointments` only if you report by service. It is not on a hot path here.
- `payments` and `audit_log` are write-heavy, so they get only the indexes above.
- Partial indexes on `deleted_at is null` are used only when the query repeats that predicate, which the `live_*` views do.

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
- **Materialised occurrences, not virtual ones:** storing each occurrence as an appointment row keeps the exclusion constraint, payments and audit trail working, and makes single-occurrence edits trivial. The cost is a generation job and a rolling horizon. `occurrence_date` is kept so moved occurrences are not regenerated.
- **Deliberately left out:** time off and holidays (add a `practitioner_time_off` table with a range type), multi-service or group appointments (add an `appointment_items` table), reminders, and auth or user accounts for practitioners.

## changelog

1. Initial schema: businesses, practitioners (first called staff), services, customers, appointments.
2. Payments: `payments` ledger for deposits and refunds, `deposit_cents` on services.
3. Customer tagging: added, then **removed** at request 7. No `tags` or `customer_tags` tables remain.
4. Multi-tenancy: `business_id` on every table, composite FKs.
5. Rename: staff to practitioners everywhere.
6. Soft deletes and audit log.
7. Tagging dropped (see 3).
8. Recurring appointments: `appointment_series`.
9. Indexes section.
