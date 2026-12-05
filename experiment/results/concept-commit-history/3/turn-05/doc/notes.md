# Notes
- Request: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments), tables with columns/types plus short rationale.
- Assumptions: multi-tenant SaaS; one service per appointment; customers scoped per business; no auth.
- Added practitioner_services and practitioner_working_hours as supporting tables (not requested explicitly).
- Needs btree_gist and citext extensions.
- Payments request: "take deposits and can refund". Added payments ledger (deposit/refund rows, refunds_payment_id), services.deposit_cents, appointments.deposit_cents snapshot.
- Assumptions: single processor (Stripe-like), full balance paid in person (not tracked), refund amount per cancellation policy (policy not modelled), refunds only against deposits.
- Tagging request: "tagging system so customers can be tagged". Added tags (per business, citext name unique) + customer_tags join. Assumed only customers are taggable, no tag categories/permissions.
- Multi-tenant request: audited all tables. Added business_id + composite FKs to practitioner_services, practitioner_working_hours, payments.refunds_payment_id; UNIQUE(business_id,id) on appointments/payments; RLS section in rationale. Assumed app.business_id session setting. provider_ref unique stays global (processor IDs).
