# Payments
- Added 045-payments.md: deposits + refunds ledger (provider assumed Stripe, default only).
- Over-refund cap is app-level (cross-row); no trigger written. Could add one if wanted.
- Single currency per appointment assumed; no payouts, fees, or tips modeled.
- Not run against live Postgres.
