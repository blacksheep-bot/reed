# Assumptions
- Multi-tenant, single location per business, customers scoped per business.
- Overlap prevention via btree_gist exclusion constraint on staff_id + tstzrange.
- SQL not executed against a live Postgres; written from knowledge.

# Payments
- Added 045-payments.md: deposits + refunds ledger (provider assumed Stripe, default only).
- Over-refund cap is app-level (cross-row); no trigger written. Could add one if wanted.
- Single currency per appointment assumed; no payouts, fees, or tips modeled.
- Not run against live Postgres.

# Tags
- Customer-only tagging, per-business tag definitions. Not applied to appointments/staff; the same join pattern would work if requested.
- SQL not run against a live Postgres.
