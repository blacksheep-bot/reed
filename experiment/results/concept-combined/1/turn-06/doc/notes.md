## Context
Request 1: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types + short rationale.
Decisions: multi-tenant via business_id + composite FKs, gist exclusion for double-booking, uuid PKs, timestamptz, cents.
Added practitioner_services and practitioner_hours beyond the 5 requested tables.
Request 2: "Add payments. We take deposits and can refund." Added services.deposit_cents, appointments.deposit_cents (snapshot),
payments ledger (kind deposit/charge/refund, refund_of self-FK, positive amounts), refund-limit trigger, appointment_balances view.
Assumed: single provider-agnostic ledger, no tax/tips/payouts. Deposit-refund policy left to app code.
Nothing tested against a live Postgres.
Request 3: "Add a tagging system so customers can be tagged." Added tags (per business, citext name, optional color) and customer_tags join table with composite FKs.
Assumed: customers only (not appointments/practitioners), free-form tags, no tag categories. Not tested against a live Postgres.
Request 4: "Make it multi-tenant. Every table needs to be scoped to a business." Audit found schema already scoped except practitioner_hours
(no business_id; fixed with composite FK + index) and appointment_balances view (added business_id). businesses is the tenant root, so exempt.
Left as-is: UNIQUE (provider, provider_ref) is global (provider IDs are globally unique). RLS NOT added (not asked); mentioned in rationale as next step.
Not tested against a live Postgres.
Request 5: "Add soft deletes to everything, and an audit log." Added deleted_at to all 10 tables (not audit_log, which is append-only),
replaced UNIQUE constraints (slug, practitioner/customer email, tag name) with partial unique indexes WHERE deleted_at IS NULL,
added deleted_at to the gist exclusion WHERE, payments trigger and appointment_balances view. New fragment 06-soft-deletes-audit.md:
audit_log table + generic jsonb trigger (actor via app.actor setting), hard-delete guard trigger (bypass with app.allow_hard_delete),
append-only triggers on audit_log. Decisions: soft delete does NOT cascade (documented), join tables keep PK and restore via upsert,
audit_log has no FK to businesses. Not tested against a live Postgres.
