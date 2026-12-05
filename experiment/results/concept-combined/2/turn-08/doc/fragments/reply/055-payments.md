## Payments (deposits and refunds)

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  appointment_id     uuid NOT NULL,
  kind               payment_kind NOT NULL,
  status             payment_status NOT NULL DEFAULT 'pending',
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),  -- always positive; kind gives direction
  currency           char(3) NOT NULL,
  refunds_payment_id uuid,                                       -- set only on refunds
  provider           text NOT NULL,                              -- e.g. 'stripe'
  provider_ref       text,                                       -- charge / refund id at the provider
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, appointment_id)     REFERENCES appointments(business_id, id),
  FOREIGN KEY (business_id, refunds_payment_id) REFERENCES payments(business_id, id),
  CHECK ((kind = 'refund') = (refunds_payment_id IS NOT NULL)),
  UNIQUE (provider, provider_ref)                                -- idempotent webhooks
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refunds_idx     ON payments (refunds_payment_id);

-- A refund must target a succeeded deposit on the same appointment and
-- may not push total refunds (pending + succeeded) above the deposit.
CREATE FUNCTION check_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dep payments%ROWTYPE; refunded integer;
BEGIN
  IF NEW.kind <> 'refund' THEN RETURN NEW; END IF;
  SELECT * INTO dep FROM payments WHERE id = NEW.refunds_payment_id FOR UPDATE;
  IF dep.kind <> 'deposit' OR dep.status <> 'succeeded' OR dep.deleted_at IS NOT NULL
     OR dep.appointment_id <> NEW.appointment_id OR dep.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund must target a succeeded deposit on the same appointment';
  END IF;
  SELECT COALESCE(sum(amount_cents), 0) INTO refunded
    FROM payments
   WHERE refunds_payment_id = dep.id AND status <> 'failed'
        AND deleted_at IS NULL AND id <> NEW.id;
  IF refunded + NEW.amount_cents > dep.amount_cents THEN
    RAISE EXCEPTION 'refund exceeds deposit';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund();
```
