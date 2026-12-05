# Assumptions
- Initial request: schema for bookings app (businesses, practitioners, services, customers, appointments) with column types + short rationale.
- Assumed: single location per business, customers scoped per business, uuid PKs, cents for money, Postgres 12+ (btree_gist exclusion).
- Added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off.

# Payments assumptions
- Request: "Add payments. We take deposits and can refund."
- Assumed: external provider (Stripe-like), partial refunds allowed, deposits per service (services.deposit_cents), refund cap enforced via row lock in txn.
- Not decided: cancellation refund policy (windows), balance collection, payouts/fees.

# Tenancy assumptions
- Request: "Make it multi-tenant. Every table needs to be scoped to a business."
- Found the schema already had business_id nearly everywhere; the fixes were the gaps (appointments lacked UNIQUE (business_id, id); several tables didn't show FK → businesses; indexes/PK not tenant-leading) plus adding RLS as real enforcement.
- Assumed: shared database, shared schema, one business_id per request set via `set_config('app.business_id', ..., true)`; `businesses` itself is the tenant root and has no business_id.
- Assumed: provider ids (payments/refunds) stay globally unique because webhooks have no tenant context.
- Not decided: practitioner login/auth across businesses (one person working at two businesses), a separate admin/migration role, per-tenant data export/deletion, schema-per-tenant alternative.
- Not run against a real Postgres; SQL is unverified. `ON DELETE SET NULL (col)` needs PG15+.

# Tags dropped
- User first asked for a customer tagging system, then said "drop the tagging system, we're not doing that."
- Removed customer_tags and customer_tag_assignments everywhere (reply sections, tenancy table/RLS list, soft-delete rules, audit examples, rationale).
- Join-table examples now use practitioner_services; the SET NULL caveat now cites refunds.created_by_practitioner_id.
- Table count is now 11. Don't re-add tags unless asked.

# Soft delete + audit log assumptions
- Request: "Add soft deletes to everything, and an audit log."
- Read "everything" literally: deleted_at on all 11 tables incl. join tables, payments and refunds. For money tables it is hide-only, and net-paid sums ignore it (deliberate; payments section previously said "never deleted").
- Assumed: soft delete does not cascade; app role has no DELETE grant; hard delete only via admin purge job.
- Assumed: join tables keep natural PKs and restore by clearing deleted_at (no surrogate id).
- Assumed: audit via AFTER row triggers with whole-row jsonb old/new, actor from `app.actor_id` / `app.actor_type` / `app.request_id` settings, alongside `app.business_id`.
- Not decided: retention period for soft-deleted rows and the audit log, GDPR redaction of audit old_data, whether to read via *_live views, whether to block deleting a parent that has live children at DB level (needs triggers).
- Not run against a real Postgres; SQL is unverified. `security_invoker` views need PG15+.

# Recurring appointments assumptions
- Request: "Add recurring appointments." (no detail given)
- Chose: appointment_series (rule) + materialized appointments rows (series_id, occurrence_date, is_exception). Horizon ~12 months, daily extender job.
- Assumed: daily/weekly/monthly with interval and weekdays only (no RRULE, no "2nd Tuesday"); series must be bounded by until_date or occurrence_count; local date + business time zone snapshot for DST.
- Assumed: conflicting dates are skipped and reported, not fatal; deposits/refunds are per occurrence; series edit "this and later" = split series.
- Not decided: whether deposit is charged once for the series or per occurrence, customer-facing UI for conflicts, behavior when a business changes time zone, series price changes after creation, what happens to future occurrences if a practitioner is deactivated.
- Table count is now 12 (notes 03-tags-dropped says 11; it was before series). Not run against Postgres; SQL unverified. `ON CONFLICT`/savepoint use is described, not tested.

# Indexes assumptions
- Request: "Add an indexes section covering the main query patterns." (no detail given)
- Added reply/068-indexes.md: one table by query pattern, consolidating the per-table "Indexes:" lines (those remain in their sections, so keep them in sync if either changes).
- New indexes proposed beyond earlier ones: appointments (business_id, practitioner_id, starts_at) and (business_id, service_id, starts_at); working_hours; time_off GiST; practitioner_services reverse; customers phone; optional pg_trgm name search.
- Assumed query patterns (calendar, availability, customer history, lookups, payments/webhooks, series generator, audit); no real workload or EXPLAIN. Not run against Postgres.
- Not decided: whether to remove the duplicated per-table index lines; whether to adopt pg_trgm.
