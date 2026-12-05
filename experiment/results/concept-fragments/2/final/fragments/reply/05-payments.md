## Payments: deposits and refunds

Two tables. `payments` records money taken from a customer (a deposit or a final balance). `refunds` records money returned against a specific payment. Both are append-only ledgers: you never edit an amount, you add a row. `deleted_at` exists for uniformity but should only hide rows created by mistake (for example a test payment); real reversals are refunds.

```sql
-- Deposit required per service (0 = none). Add to services:
ALTER TABLE services
    ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
        CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    appointment_id uuid       NOT NULL,
    kind          text        NOT NULL DEFAULT 'deposit'
                  CHECK (kind IN ('deposit','balance','full')),
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed','cancelled')),
    provider      text        NOT NULL,                 -- e.g. 'stripe'
    provider_ref  text,                                 -- e.g. PaymentIntent / charge id
    failure_reason text,
    paid_at       timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz,
    UNIQUE (business_id, id),
    UNIQUE (provider, provider_ref),                    -- idempotency for webhooks
    FOREIGN KEY (business_id, appointment_id)
        REFERENCES appointments(business_id, id)
);
CREATE INDEX ON payments (appointment_id);

CREATE TABLE refunds (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid        NOT NULL,
    payment_id    uuid        NOT NULL,
    amount_cents  integer     NOT NULL CHECK (amount_cents > 0),
    currency      char(3)     NOT NULL,
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','succeeded','failed')),
    reason        text,                                 -- e.g. 'customer_cancelled'
    provider_ref  text,
    refunded_by   uuid,                                 -- null if automatic
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz,
    UNIQUE (provider_ref),
    FOREIGN KEY (business_id, payment_id)
        REFERENCES payments(business_id, id),
    FOREIGN KEY (business_id, refunded_by)              -- skipped when refunded_by is null
        REFERENCES practitioners(business_id, id)
);
CREATE INDEX ON refunds (payment_id);
```

Rules to enforce in application code, inside a transaction that locks the payment row (`SELECT ... FOR UPDATE`):

- A refund may only be created against a `succeeded` payment.
- Sum of non-failed refunds for a payment must not exceed the payment's `amount_cents`. This is a cross-row rule, so a plain `CHECK` can't express it.
- Refund currency must equal the payment currency.

Net paid for an appointment:

```sql
SELECT a.id,
       COALESCE(SUM(p.amount_cents) FILTER (WHERE p.status = 'succeeded' AND p.deleted_at IS NULL), 0)
     - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
                 JOIN payments p2 ON p2.id = r.payment_id
                 WHERE p2.appointment_id = a.id AND r.status <> 'failed'
                   AND r.deleted_at IS NULL AND p2.deleted_at IS NULL), 0) AS net_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
WHERE a.business_id = $1 AND a.deleted_at IS NULL
GROUP BY a.id;
```
