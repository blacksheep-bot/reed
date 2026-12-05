## Payments (deposits and refunds)

One ledger table: money in is a `deposit` (or `balance`) row, money back is a `refund` row pointing at the payment it reverses. Nothing is updated in place, so the history stays auditable.

**appointments**: add two columns

| column | type | notes |
|---|---|---|
| deposit_cents | integer NOT NULL | default 0, CHECK >= 0 and <= price_cents; amount required to confirm |
| payment_status | text NOT NULL | CHECK in (`unpaid`,`deposit_paid`,`paid`,`partially_refunded`,`refunded`); denormalised from the ledger, default `unpaid` |

**payments**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | UNIQUE (business_id, id) |
| appointment_id | uuid NOT NULL | composite FK (business_id, appointment_id) → appointments (add `UNIQUE (business_id, id)` there) |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers |
| kind | text NOT NULL | CHECK in (`deposit`,`balance`,`refund`) |
| refund_of | uuid | composite FK (business_id, refund_of) → payments (add `UNIQUE (business_id, id)`); required when kind = `refund`, null otherwise |
| amount_cents | integer NOT NULL | CHECK > 0; always positive, `kind` gives the direction |
| currency | char(3) NOT NULL | must match the appointment |
| status | text NOT NULL | CHECK in (`pending`,`succeeded`,`failed`,`cancelled`) |
| provider | text NOT NULL | e.g. `stripe` |
| provider_payment_id | text | gateway charge/intent or refund id; UNIQUE (provider, provider_payment_id) |
| idempotency_key | text NOT NULL | UNIQUE (business_id, idempotency_key); stops a retried request from charging or refunding twice |
| failure_reason | text | |
| refund_reason | text | |
| created_at, updated_at | timestamptz NOT NULL | |

```sql
ALTER TABLE payments ADD CONSTRAINT refund_link CHECK (
  (kind = 'refund') = (refund_of IS NOT NULL)
);
```

Rule enforced in the app inside a transaction (lock the original payment row first): the sum of `succeeded` refunds for a payment must not exceed its `amount_cents`.

Typical flow:
1. Booking creates the appointment as `pending` with `deposit_cents` set, plus a `pending` deposit row.
2. The gateway webhook marks it `succeeded`. The appointment becomes `confirmed` and `payment_status = 'deposit_paid'`.
3. On cancellation, insert a `refund` row (full or partial, per the business's policy). When it succeeds, update `payment_status`.

Add policy columns to **businesses**: `deposit_percent smallint` (or use a fixed `deposit_cents` per service) and `refund_window_hours integer` for the free-cancellation cutoff.

Index: `(appointment_id)`, `(refund_of)`.
