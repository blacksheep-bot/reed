# Payments assumptions
- Request: "Add payments. We take deposits and can refund."
- Assumed: external provider (Stripe-like), partial refunds allowed, deposits per service (services.deposit_cents), refund cap enforced via row lock in txn.
- Not decided: cancellation refund policy (windows), balance collection, payouts/fees.
