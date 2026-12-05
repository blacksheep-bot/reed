## Payments (deposits and refunds)

One row per money movement. A deposit is a `deposit` row; a refund is a `refund` row pointing at the deposit it reverses. Partial and multiple refunds are allowed, and a trigger stops total refunds from exceeding the deposit.

```sql
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('deposit','refund')),
  parent_payment_id  uuid,                        -- refund -> the deposit being refunded
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','succeeded','failed')),
  provider           text NOT NULL,               -- e.g. 'stripe'
  provider_ref       text,                        -- charge / refund id at the provider
  idempotency_key    text NOT NULL,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (parent_payment_id IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id)    REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, parent_payment_id) REFERENCES payments(business_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_parent_idx      ON payments (parent_payment_id);

-- Refunds must reference a succeeded deposit on the same appointment and currency,
-- and total non-failed refunds must not exceed the deposit.
CREATE FUNCTION payments_check_refund() RETURNS trigger AS $$
DECLARE
  dep      payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' THEN RETURN NEW; END IF;

  SELECT * INTO dep FROM payments WHERE id = NEW.parent_payment_id FOR UPDATE;  -- serialises concurrent refunds
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded'
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must reference a succeeded deposit on the same appointment and currency';
  END IF;

  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE parent_payment_id = NEW.parent_payment_id
     AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed deposit (%)', refunded + NEW.amount_cents, dep.amount_cents;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER payments_refund_guard
  BEFORE INSERT OR UPDATE OF amount_cents, status ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_check_refund();
```

Net amount held for an appointment:

```sql
SELECT appointment_id,
       sum(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS net_cents
FROM payments
WHERE status = 'succeeded' AND deleted_at IS NULL
GROUP BY appointment_id;
```
