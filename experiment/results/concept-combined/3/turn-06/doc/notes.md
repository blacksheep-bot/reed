# Assumptions
- Initial request: schema for bookings app (businesses, practitioners, services, customers, appointments) with column types + short rationale.
- Assumed: single location per business, customers scoped per business, uuid PKs, cents for money, Postgres 12+ (btree_gist exclusion).
- Added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off.

# Payments assumptions
- Request: "Add payments. We take deposits and can refund."
- Assumed: external provider (Stripe-like), partial refunds allowed, deposits per service (services.deposit_cents), refund cap enforced via row lock in txn.
- Not decided: cancellation refund policy (windows), balance collection, payouts/fees.

# Tags assumptions
- Request: "Add a tagging system so customers can be tagged."
- Assumed: tags are per business (not global), many-to-many via customer_tag_assignments, free-form names (case-insensitive unique), optional color, flat (no hierarchy/categories).
- Originally assumed hard delete of tags/assignments (cascade). Superseded: user asked for soft deletes on everything, so tags and assignments now have deleted_at and no cascade (see 05-soft-delete-audit.md).
- Not decided: tagging other entities (appointments, practitioners), tag limits per customer, auto-tagging rules, whether practitioner roles restrict who can manage tags.
- Not run against a real Postgres; SQL is unverified.

# Tenancy assumptions
- Request: "Make it multi-tenant. Every table needs to be scoped to a business."
- Found the schema already had business_id nearly everywhere; the fixes were the gaps (appointments lacked UNIQUE (business_id, id); several tables didn't show FK → businesses; indexes/PK not tenant-leading) plus adding RLS as real enforcement.
- Assumed: shared database, shared schema, one business_id per request set via `set_config('app.business_id', ..., true)`; `businesses` itself is the tenant root and has no business_id.
- Assumed: provider ids (payments/refunds) stay globally unique because webhooks have no tenant context.
- Not decided: practitioner login/auth across businesses (one person working at two businesses), a separate admin/migration role, per-tenant data export/deletion, schema-per-tenant alternative.
- Not run against a real Postgres; SQL is unverified. `ON DELETE SET NULL (col)` needs PG15+.

# Soft delete + audit log assumptions
- Request: "Add soft deletes to everything, and an audit log."
- Read "everything" literally: deleted_at on all 13 tables incl. join tables, payments and refunds. For money tables it is hide-only, and net-paid sums ignore it (deliberate; payments section previously said "never deleted").
- Assumed: soft delete does not cascade; app role has no DELETE grant; hard delete only via admin purge job.
- Assumed: join tables keep natural PKs and restore by clearing deleted_at (no surrogate id).
- Assumed: audit via AFTER row triggers with whole-row jsonb old/new, actor from `app.actor_id` / `app.actor_type` / `app.request_id` settings, alongside `app.business_id`.
- Tag assignments FKs changed from ON DELETE CASCADE to NO ACTION.
- Not decided: retention period for soft-deleted rows and the audit log, GDPR redaction of audit old_data, whether to read via *_live views, whether to block deleting a parent that has live children at DB level (needs triggers).
- Not run against a real Postgres; SQL is unverified. `security_invoker` views need PG15+.
