# Notes

- Request 1: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments), tables with columns/types + short rationale.
- Request 2: "Add payments. We take deposits and can refund." -> added services.deposit_cents, payments, refunds.
- Assumptions: single-location businesses, customers scoped per business, no auth, bigint identity PKs.
- Payments assumptions: one processor-agnostic `provider` column (Stripe-like); deposit is a fixed cents amount per service (no percentage); single currency per payment equal to appointment currency (not enforced by DB); refunds are always against a payment, partial allowed; no disputes/chargebacks, no payouts, no stored cards.
- Open: over-refund limit is enforced in app/trigger, not DDL. Payments `business_id` has no composite FK to appointments (appointments has no UNIQUE(business_id,id)); could add for tenant safety.
- Added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off (needed for availability).
- Not executed against a real Postgres; DDL written from knowledge. Needs extensions citext and btree_gist.
- Request 3: "Add a tagging system so customers can be tagged." -> tags + customer_tags (per-business tags, M2M). Assumed only customers are taggable (not appointments); tags are free-form, no categories/hierarchy.
- Request 4: "Make it multi-tenant, every table scoped to a business." -> added business_id + composite FKs to practitioner_working_hours, practitioner_time_off, refunds; payments now composite-FK to appointments (added UNIQUE(business_id,id) on appointments/payments); issued_by/tagged_by composite to practitioners; idempotency keys unique per business. businesses is tenant root. RLS mentioned only as optional. Still not run on real Postgres. practitioner_services/customer_tags PKs unchanged (ids already globally unique).
