## Payments (deposits and refunds)

```sql
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed');
CREATE TYPE refund_status  AS ENUM ('pending', 'succeeded', 'failed');

-- Money in: a deposit (or any payment) against an appointment
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid NOT NULL,
  appointment_id      uuid NOT NULL,
  amount_cents        integer NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL,
  status              payment_status NOT NULL DEFAULT 'pending',
  provider            text NOT NULL,             -- e.g. 'stripe'
  provider_payment_id text,                      -- processor's charge/intent id
  idempotency_key     text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  deleted_at          timestamptz,
  -- processor ids and idempotency keys stay unique even after soft delete,
  -- so a webhook retry can't resurrect a duplicate
  UNIQUE (business_id, id),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, appointment_id)
    REFERENCES appointments(business_id, id)
);

-- Money out: partial or full refund of one payment
CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid NOT NULL,
  payment_id         uuid NOT NULL,
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  status             refund_status NOT NULL DEFAULT 'pending',
  reason             text,
  provider_refund_id text UNIQUE,
  idempotency_key    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  refunded_at        timestamptz,
  deleted_at         timestamptz,
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id)
    REFERENCES payments(business_id, id)
);

CREATE INDEX ON payments (business_id, appointment_id) WHERE deleted_at IS NULL;
CREATE INDEX ON refunds (business_id, payment_id) WHERE deleted_at IS NULL;

-- Guard: refunds can never exceed what was paid (soft-deleted refunds don't count)
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  IF NEW.status = 'failed' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT amount_cents INTO paid FROM payments
    WHERE business_id = NEW.business_id AND id = NEW.payment_id
    FOR UPDATE;                                -- serialises concurrent refunds
  SELECT COALESCE(SUM(amount_cents), 0) INTO refunded FROM refunds
    WHERE business_id = NEW.business_id AND payment_id = NEW.payment_id
      AND status <> 'failed' AND deleted_at IS NULL AND id <> NEW.id;
  IF refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment amount';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_check BEFORE INSERT OR UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_total();

-- Net amount held per live appointment
CREATE VIEW appointment_balances AS
SELECT a.business_id,
       a.id AS appointment_id,
       COALESCE(p.paid, 0)     AS paid_cents,
       COALESCE(r.refunded, 0) AS refunded_cents,
       COALESCE(p.paid, 0) - COALESCE(r.refunded, 0) AS net_cents
FROM appointments a
LEFT JOIN (SELECT business_id, appointment_id, SUM(amount_cents) AS paid
           FROM payments WHERE status = 'succeeded' AND deleted_at IS NULL
           GROUP BY 1, 2) p
       ON p.business_id = a.business_id AND p.appointment_id = a.id
LEFT JOIN (SELECT pay.business_id, pay.appointment_id, SUM(rf.amount_cents) AS refunded
           FROM refunds rf
           JOIN payments pay ON pay.business_id = rf.business_id AND pay.id = rf.payment_id
           WHERE rf.status = 'succeeded' AND rf.deleted_at IS NULL AND pay.deleted_at IS NULL
           GROUP BY 1, 2) r
       ON r.business_id = a.business_id AND r.appointment_id = a.id
WHERE a.deleted_at IS NULL;
```
