# Notes
- Request: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types + short rationale.
- Follow-up: "Add payments. We take deposits and can refund." -> added payments + refunds tables, payment_status/refund_status enums, deposit_cents on services and appointments.
- Assumptions: single location per business, customers scoped per business, no auth tables, Postgres 12+ (identity columns, btree_gist, citext). Payments: one PSP (provider text column), deposits only (no balance/tip/payout tracking), refunds only against a payment, cap enforced in app (not DB).
- Added extras beyond the five asked tables: practitioner_services, practitioner_availability (needed for a usable model).
- Not verified by running against a live Postgres instance.
- Follow-up: "Add a tagging system..." was later reverted: user said drop it. tags + customer_tags removed everywhere (DDL, indexes, audit, trigger, notes).
- Follow-up: "Make it multi-tenant. Every table scoped to a business." -> most tables already had business_id; added it to practitioner_availability and practitioner_services with composite FKs. businesses is the tenant root. RLS only suggested in rationale, not implemented. Not run against Postgres.
- Follow-up: "Add soft deletes to everything, and an audit log." -> deleted_at on all 9 tables; unique natural keys (slug, emails) became partial unique indexes; exclusion constraint ignores deleted; audit_log + generic audit_row() trigger on all tables, append-only trigger, actor via SET LOCAL app.actor_id. Assumed: audit_log itself not soft-deleted; no cascade of soft deletes; idempotency/provider-id uniques left global. Not run against Postgres.
