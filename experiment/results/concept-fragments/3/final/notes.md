# Assumptions
- Multi-tenant, single location per business, customers scoped per business.
- Overlap prevention via btree_gist exclusion constraint on practitioner_id + tstzrange.
- SQL not executed against a live Postgres; written from knowledge.
- Tenancy audit: every table has business_id; refund->deposit FK and practitioners_working_hours made composite; view exposes business_id. `businesses` itself is the tenant root. No RLS policies written (could add).

# Payments
- Added 045-payments.md: deposits + refunds ledger (provider assumed Stripe, default only).
- Over-refund cap is app-level (cross-row); no trigger written. Could add one if wanted.
- Single currency per appointment assumed; no payouts, fees, or tips modeled.
- Not run against live Postgres.

# Soft delete + audit
- Added deleted_at to all 8 tables; replaced UNIQUE on slug/email with partial unique indexes (live rows only). Exclusion constraint and balances view filter deleted rows.
- Join tables keep their PK; re-adding does ON CONFLICT DO UPDATE SET deleted_at = NULL.
- Soft delete does not cascade (app-level). No auto-converting DELETE trigger, no *_live views, no RLS.
- audit_log: generic AFTER row trigger, actor via app.actor_id GUC, no FK to businesses, append-only trigger. Updates changing only updated_at are skipped. Large jsonb snapshots; no retention/partitioning.
- Soft-deleted payments are excluded from balances (judgment call).
- SQL not run against live Postgres.

# Recurring appointments
- Added 042-recurring.md: appointment_series (rule: daily/weekly/monthly, interval, weekdays, until_date XOR max_occurrences) + series_id/occurrence_date on appointments; unique (series_id, occurrence_date) for idempotent generation.
- Materialized occurrences (90-day horizon, nightly extend); generation is app code, no SQL generator written. Monthly day-31 handling left to app.
- Fixed a pre-existing syntax error (trailing comma in businesses DDL).
- Not run against live Postgres.

# Changelog
- Request order (from session transcripts): 1 schema, 2 payments, 3 customer tagging, 4 multi-tenant, 5 rename staff->practitioners, 6 soft delete+audit, 7 drop tagging, 8 recurring, 9 indexes, 10 changelog question.
- Third request = tagging; dropped in request 7; grep confirms no "tag" anywhere in the doc.

# Indexes
- Added 052-indexes.md before rationale: query-pattern table + 2 new partial indexes (appointments_practitioner_time, appointments_upcoming).
- Not run against live Postgres; no EXPLAIN checked. FK indexes for service_id not added.
