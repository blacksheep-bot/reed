## Payments (deposits and refunds)

One ledger table: every money movement is a row. A deposit is a `payment`, a refund is a `refund` that points at the payment it reverses. Rows are never updated to change amounts, so the history stays auditable.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'balance', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

-- Deposit policy per service (0 = no deposit required)
ALTER TABLE services
  ADD COLUMN deposit_cents integer NOT NULL DEFAULT 0
    CHECK (deposit_cents >= 0 AND deposit_cents <= price_cents);

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id     uuid NOT NULL,
  customer_id        uuid NOT NULL,
  kind               payment_kind   NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer  NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3)  NOT NULL,
  refund_of          uuid,                       -- set only when kind = 'refund'
  provider           text NOT NULL,              -- e.g. 'stripe'
  provider_ref       text,                       -- charge / refund id at the provider
  idempotency_key    text NOT NULL,              -- protects against double-submits and webhook retries
  failure_reason     text,
  reason             text,                       -- why refunded, free text
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,                -- hides the row only; money maths still counts it
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, customer_id)    REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, refund_of)      REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- Block refunding more than was paid (counts pending refunds too, so concurrent requests can't over-refund)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig payments%ROWTYPE;
  refunded bigint;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  -- lock the original payment row to serialize concurrent refunds
  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' THEN
    RAISE EXCEPTION 'can only refund a succeeded payment';
  END IF;
  IF orig.currency <> NEW.currency OR orig.appointment_id <> NEW.appointment_id THEN
    RAISE EXCEPTION 'refund must match payment currency and appointment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds original payment';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net paid per appointment (succeeded rows only)
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.business_id = a.business_id AND p.appointment_id = a.id AND p.status = 'succeeded'
GROUP BY a.business_id, a.id, a.price_cents;
```

Typical flow:

1. **Deposit:** on booking, insert `kind='deposit'`, `status='pending'`, `amount_cents = services.deposit_cents`, with a fresh `idempotency_key`. Create the charge at the provider, then set `status='succeeded'` from the provider webhook and confirm the appointment.
2. **Refund:** insert `kind='refund'`, `refund_of = <deposit id>`, `status='pending'`. Call the provider's refund API, then mark it `succeeded` or `failed` from the webhook. Partial refunds work by inserting several refund rows, and the trigger caps their total.
3. **Cancellation policy** (full, partial or no deposit refund depending on notice) lives in application code. The schema only enforces that refunds never exceed what was paid.
