# Assumptions
- Multi-tenant, one business per tenant; customers scoped per business.
- Postgres 13+ with citext and btree_gist; UUID PKs (gen_random_uuid built in since PG13).
- Weekday 0 = Sunday. Not tested against a live database; SQL written by hand.
- Payments (added): single `payments` ledger, kind deposit/balance/refund, refunds link via refund_of; provider-agnostic (provider + provider_ref), Stripe-style webhooks assumed. Cancellation/refund policy left to app code. Not run against a live DB. No payouts/fees/disputes/multi-currency conversion modeled.
- Tenancy pass: every table except businesses has NOT NULL business_id with composite FK to parent (business_id, id). Fixed practitioner_working_hours (was missing), appointment_balances view, moved appointments UNIQUE(business_id,id) inline. RLS not added (mentioned only).
- Tags (added): tags + customer_tags join table, composite FKs enforce same-business; citext names. Not run against a live DB.
- Soft delete + audit (added): deleted_at on all 10 tables; partial unique indexes (slug, customer email, tag name); exclusion constraint ignores deleted. Generic trigger audit_row_change -> audit_log (jsonb old/new, actor via app.actor_id setting, append-only trigger). No cascade of soft deletes, no *_live views written. payments.deleted_at hides only; money maths still counts. Not run against a live DB.
