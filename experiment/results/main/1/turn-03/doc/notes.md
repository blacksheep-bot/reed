# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with rationale.
- Assumptions: multi-tenant by business_id; single location; one service per appointment; customers scoped per business; Postgres 12+ (btree_gist, citext extensions).
- Not verified by running against a live Postgres.
- Payments added: deposits + refunds only, ledger table `payments`, Stripe assumed as default provider (column, not hardcoded), deposit fixed amount in cents (not percent). Refund<=deposit cap left to app-level locking. Full balance/tips not modeled.
- Tags added: `tags` (per business) + `customer_tags` join, customers only (not appointments/staff). Assumed free-form names with optional color; no tag categories. Not run against live Postgres.
- reply.md holds the full answer; edit in place for follow-ups.
