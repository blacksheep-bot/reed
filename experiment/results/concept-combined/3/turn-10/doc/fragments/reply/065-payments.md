## payments, refunds

Deposits are `payments` rows tied to an appointment. Refunds are separate rows tied to a payment, so a payment can be refunded in parts and the history is kept. Rows are never updated to "undo" money movement. They have `deleted_at` like every table, but it only hides a row created by mistake (for example a test payment). It never reverses money, and sums of net paid amounts ignore it.

**payments**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| appointment_id | uuid | composite FK (business_id, appointment_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| kind | text | NOT NULL, default `'deposit'`, CHECK in (`deposit`,`balance`) |
| amount_cents | integer | NOT NULL, CHECK > 0 |
| currency | char(3) | NOT NULL, copied from the business |
| status | text | NOT NULL, default `'pending'`, CHECK in (`pending`,`succeeded`,`failed`) |
| provider | text | NOT NULL (e.g. `stripe`) |
| provider_payment_id | text | UNIQUE (provider, provider_payment_id) |
| idempotency_key | text | NOT NULL, UNIQUE (business_id, idempotency_key), so retries can't double-charge |
| failure_reason | text | |
| paid_at | timestamptz | set when `succeeded` |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete (hide only, see above). Unique keys stay unconditional so a deleted row still blocks a duplicate charge |
| | | UNIQUE (business_id, id) |

**refunds**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| payment_id | uuid | composite FK (business_id, payment_id) |
| amount_cents | integer | NOT NULL, CHECK > 0 |
| reason | text | e.g. `customer_cancelled`, `business_cancelled`, `goodwill` |
| status | text | NOT NULL, default `'pending'`, CHECK in (`pending`,`succeeded`,`failed`) |
| provider_refund_id | text | UNIQUE (provider, provider_refund_id) |
| idempotency_key | text | NOT NULL, UNIQUE (business_id, idempotency_key) |
| created_by_practitioner_id | uuid | composite FK (business_id, practitioner_id), null if automatic; no composite `SET NULL` (see Tenant scoping) |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete (hide only) |

**Refund cap.** Total refunds (pending and succeeded) for a payment must not exceed its amount. A CHECK can't see other rows, so enforce it in the refund transaction:

```sql
BEGIN;
SELECT amount_cents FROM payments WHERE business_id = $2 AND id = $1 AND status = 'succeeded' FOR UPDATE;
-- reject if COALESCE(SUM(amount_cents) FILTER (WHERE status <> 'failed'), 0) + $new > amount_cents
INSERT INTO refunds (...) VALUES (...);
COMMIT;
```

The `FOR UPDATE` lock serializes concurrent refunds on the same payment. A constraint trigger can repeat the check as a backstop.

**Derived, not stored:** the net paid amount is the sum of succeeded payments minus the sum of non-failed refunds. Show "refunded" or "partially refunded" from that, rather than adding a status column that can drift.

**Changes to earlier tables**

- `services.deposit_cents` integer NOT NULL, default 0, CHECK `>= 0 AND <= price_cents`.
- `appointments.deposit_cents` integer NOT NULL, default 0, a snapshot of the deposit required at booking time.
- An appointment can start as `pending` and move to `confirmed` once its deposit payment succeeds.

Index: `payments (business_id, appointment_id)`, `refunds (business_id, payment_id)`.
