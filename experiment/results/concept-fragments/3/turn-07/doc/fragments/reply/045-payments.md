## Payments (deposits and refunds)

An appointment can require a deposit (set per service, snapshotted on the appointment). Money movement is an append-only ledger: each deposit and each refund is its own row in `payments`, and a refund points at the deposit it reverses. Balances are derived, never stored.

```sql
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  ADD CONSTRAINT services_deposit_le_price CHECK (deposit_cents <= price_cents);

ALTER TABLE appointments
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot at booking time
  ADD CONSTRAINT appointments_deposit_le_price CHECK (deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),   -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  refunds_payment_id uuid,                                        -- set only on refunds
  provider           text NOT NULL DEFAULT 'stripe',
  provider_ref       text,                                        -- e.g. charge / refund id
  idempotency_key    text NOT NULL,
  reason             text,
  failure_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  UNIQUE (business_id, idempotency_key),
  UNIQUE (business_id, id),
  UNIQUE (business_id, provider, provider_ref),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL))
);

-- appointments needs a (business_id, id) key for the composite FK above
ALTER TABLE appointments ADD UNIQUE (business_id, id);

CREATE INDEX ON payments (business_id, appointment_id);
CREATE INDEX ON payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL;

-- Net amount held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id, a.id AS appointment_id,
       COALESCE(SUM(CASE WHEN p.kind = 'deposit' THEN p.amount_cents ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.status = 'succeeded' AND p.deleted_at IS NULL
GROUP BY a.business_id, a.id;
```

How it works:

- **Take a deposit:** insert a `deposit` row as `pending` with a client-generated `idempotency_key`, call the provider, then mark it `succeeded` or `failed` (usually from the provider webhook). Confirm the appointment once the deposit succeeds.
- **Refund:** insert a `refund` row referencing the deposit via `refunds_payment_id`. The app must check, inside one transaction that locks the deposit row (`SELECT ... FOR UPDATE`), that succeeded plus pending refunds don't exceed the deposit amount. That rule spans rows, so a plain constraint can't enforce it. Partial refunds work, and so do several refunds against one deposit.
- **Refund policy** (for example, full refund if cancelled 24 hours or more ahead) is application logic. The schema only records what happened, and `reason` can say why.
- **Safe retries:** `idempotency_key` stops a retried request from charging or refunding twice. `provider_ref` is unique per business so a replayed webhook can't create a duplicate.
