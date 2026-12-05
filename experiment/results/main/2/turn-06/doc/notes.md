# Notes
- Task: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types + short rationale.
- Delivered in reply.md. Added extras: practitioner_working_hours, practitioner_services (join).
- Payments request: "we take deposits and can refund". Added services.deposit_cents, appointments.deposit_cents, payments, refunds tables + enums.
- Assumptions: multi-tenant by business_id; customers scoped per business; cents for money; provider assumed Stripe-like with webhooks (provider not confirmed); deposits only (no full-payment/tips/payouts); no external sources used.
- Tagging request: "tagging system so customers can be tagged". Added tags + customer_tags (per-business, composite FKs). Assumed customers only (not appointments), free-form tags, no tag categories.
- Possible follow-ups: ask which provider, forfeit-deposit/cancellation policy (refund window), time off table, RLS policies, recurring appointments, full runnable DDL.
- Multi-tenant request: added business_id + composite FKs to practitioner_working_hours and practitioner_services (the only tables lacking it); idempotency keys now unique per business; RLS described in rationale, no policy DDL written. Practitioner/user auth for tenants not modeled.
- Soft delete + audit request: added deleted_at(/deleted_by) to all tables, partial uniques, Soft deletes section, audit_log table + generic trigger (jsonb snapshots, append-only). Assumed: no DELETE by app, payments/refunds blocked from soft delete, deleted_by only on actor-facing tables, RLS tenant-only.
