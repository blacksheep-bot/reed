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
