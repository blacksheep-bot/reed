# Notes
- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments), tables with columns/types plus short rationale.
- Assumptions: multi-tenant SaaS; one service per appointment; customers scoped per business; no auth.
- Added staff_services and staff_working_hours as supporting tables (not requested explicitly).
- Needs btree_gist and citext extensions.
- Payments request: "take deposits and can refund". Added payments ledger (deposit/refund rows, refunds_payment_id), services.deposit_cents, appointments.deposit_cents snapshot.
- Assumptions: single processor (Stripe-like), full balance paid in person (not tracked), refund amount per cancellation policy (policy not modelled), refunds only against deposits.
- Tagging request: "tagging system so customers can be tagged". Added tags (per business, citext name unique) + customer_tags join. Assumed only customers are taggable, no tag categories/permissions.
