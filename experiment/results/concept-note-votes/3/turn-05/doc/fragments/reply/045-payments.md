## payments and refunds

Deposits are taken when booking. `services.deposit_cents` sets the amount, and `appointments.deposit_cents` snapshots it. Money movement is kept in two tables. Neither is overwritten after settling: a refund is a new row.

**payments** (money taken from a customer)

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| appointment_id | uuid NOT NULL | composite FK (business_id, appointment_id) → appointments |
| customer_id | uuid NOT NULL | composite FK → customers |
| kind | text NOT NULL | CHECK in ('deposit','balance'); default 'deposit' |
| amount_cents | integer NOT NULL | CHECK > 0 |
| currency | char(3) NOT NULL | |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed','cancelled') |
| provider | text NOT NULL | e.g. `stripe` |
| provider_payment_id | text NOT NULL | UNIQUE (provider, provider_payment_id) |
| idempotency_key | text | UNIQUE (business_id, idempotency_key) |
| paid_at | timestamptz | set when status becomes succeeded |
| created_at / updated_at | timestamptz NOT NULL | |

**refunds**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| payment_id | uuid NOT NULL | composite FK (business_id, payment_id) → payments |
| amount_cents | integer NOT NULL | CHECK > 0; partial refunds allowed |
| reason | text | e.g. cancelled by customer, cancelled by business |
| status | text NOT NULL | CHECK in ('pending','succeeded','failed') |
| provider_refund_id | text | UNIQUE (provider_refund_id) where not null |
| created_by | uuid | practitioner who issued it; composite FK → practitioners |
| created_at / processed_at | timestamptz | |

A refund can't exceed what was paid. A trigger checks this on insert and update, locking the payment row so concurrent refunds can't over-refund:

```sql
CREATE FUNCTION check_refund_total() RETURNS trigger AS $$
DECLARE paid integer; refunded integer;
BEGIN
  SELECT amount_cents INTO paid FROM payments
    WHERE id = NEW.payment_id AND business_id = NEW.business_id AND status = 'succeeded' FOR UPDATE;
  IF paid IS NULL THEN RAISE EXCEPTION 'payment not succeeded'; END IF;
  SELECT COALESCE(SUM(amount_cents),0) INTO refunded FROM refunds
    WHERE payment_id = NEW.payment_id AND business_id = NEW.business_id AND status IN ('pending','succeeded')
      AND id <> NEW.id;
  IF refunded + NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund exceeds payment';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER refunds_total BEFORE INSERT OR UPDATE OF amount_cents, status ON refunds
  FOR EACH ROW WHEN (NEW.status IN ('pending','succeeded'))
  EXECUTE FUNCTION check_refund_total();
```

Net paid per appointment:

```sql
SELECT p.appointment_id,
       SUM(p.amount_cents) - COALESCE(SUM(r.refunded),0) AS net_cents
FROM payments p
LEFT JOIN (SELECT payment_id, SUM(amount_cents) refunded FROM refunds
           WHERE status = 'succeeded' GROUP BY payment_id) r ON r.payment_id = p.id
WHERE p.status = 'succeeded'
GROUP BY p.appointment_id;
```

Refund policy (for example, a full refund only if cancelled 24 hours or more ahead) belongs in app code. The schema records what happened.
