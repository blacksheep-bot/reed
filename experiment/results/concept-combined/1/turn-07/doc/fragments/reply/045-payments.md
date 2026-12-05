## payments (deposits and refunds)

A service can require a deposit (`services.deposit_cents`), copied onto the appointment at booking time like the price. Each money movement is one row in `payments`.

```sql
CREATE TYPE payment_kind   AS ENUM ('deposit', 'charge', 'refund');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid           NOT NULL,
  appointment_id uuid           NOT NULL,
  kind           payment_kind   NOT NULL,
  status         payment_status NOT NULL DEFAULT 'pending',
  amount_cents   integer        NOT NULL CHECK (amount_cents > 0),  -- always positive; kind sets direction
  currency       char(3)        NOT NULL,
  refund_of      uuid,          -- set only on refunds: the payment being reversed
  reason         text,
  provider       text,          -- e.g. 'stripe'
  provider_ref   text,          -- provider's charge/refund id
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  deleted_at     timestamptz,

  UNIQUE (appointment_id, id),
  UNIQUE (provider, provider_ref),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL)),

  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments(business_id, id),
  -- a refund must belong to the same appointment as the payment it reverses
  FOREIGN KEY (appointment_id, refund_of)   REFERENCES payments(appointment_id, id)
);

CREATE INDEX payments_appointment_idx ON payments (appointment_id);
CREATE INDEX payments_refund_of_idx   ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- refunds can't exceed the original payment (a CHECK can't see other rows)
CREATE FUNCTION check_refund_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  orig     payments%ROWTYPE;
  refunded integer;
BEGIN
  IF NEW.kind <> 'refund' OR NEW.status = 'failed' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO orig FROM payments WHERE id = NEW.refund_of FOR UPDATE;  -- serialises concurrent refunds

  IF orig.kind = 'refund' OR orig.status <> 'succeeded' OR orig.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'can only refund a succeeded deposit or charge';
  END IF;
  IF orig.currency <> NEW.currency THEN
    RAISE EXCEPTION 'refund currency must match the original payment';
  END IF;

  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded
  FROM payments
  WHERE refund_of = NEW.refund_of AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;

  IF refunded + NEW.amount_cents > orig.amount_cents THEN
    RAISE EXCEPTION 'refunds (%) would exceed original payment (%)',
      refunded + NEW.amount_cents, orig.amount_cents;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payments_check_refund
  BEFORE INSERT OR UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- net money held per appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       a.price_cents,
       a.deposit_cents,
       COALESCE(SUM(CASE WHEN p.kind <> 'refund' THEN p.amount_cents
                         ELSE -p.amount_cents END)
                FILTER (WHERE p.status = 'succeeded'), 0) AS net_paid_cents
FROM appointments a
LEFT JOIN payments p ON p.appointment_id = a.id AND p.business_id = a.business_id
                    AND p.deleted_at IS NULL
WHERE a.deleted_at IS NULL
GROUP BY a.business_id, a.id;
```

Typical flow: create a `deposit` row as `pending`, flip it to `succeeded` from the provider webhook, and on cancellation insert a `refund` row with `refund_of` set to the deposit. Whether a cancellation refunds the deposit (for example, only if cancelled more than 24 hours ahead) is a business rule for app code, not the schema.
