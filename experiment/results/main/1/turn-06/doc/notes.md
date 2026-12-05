# Notes
- Task: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with rationale.
- Assumptions: multi-tenant by business_id; single location; one service per appointment; customers scoped per business; Postgres 12+ (btree_gist, citext extensions).
- Not verified by running against a live Postgres.
- Payments added: deposits + refunds only, ledger table `payments`, Stripe assumed as default provider (column, not hardcoded), deposit fixed amount in cents (not percent). Refund<=deposit cap left to app-level locking. Full balance/tips not modeled.
- Tags added: `tags` (per business) + `customer_tags` join, customers only (not appointments/practitioners). Assumed free-form names with optional color; no tag categories. Not run against live Postgres.
- reply.md holds the full answer; edit in place for follow-ups.
- Multi-tenant pass: business_id added to practitioner_working_hours, practitioner_time_off, practitioner_services, payments (composite FKs), appointments UNIQUE(business_id,id), view, RLS block. Idempotency/provider_ref uniqueness now per business. Not run on live Postgres.
- Soft delete + audit pass: deleted_at on all 11 tables, BEFORE DELETE trigger converts to soft delete (app.hard_delete=on bypasses), partial unique indexes, join tables got surrogate id, audit_log + generic audit_row trigger (actor from app.actor_id), append-only triggers, RLS on audit_log. No cascade of soft deletes (documented). Payments idempotency uniques deliberately not partial. Not run on live Postgres.
