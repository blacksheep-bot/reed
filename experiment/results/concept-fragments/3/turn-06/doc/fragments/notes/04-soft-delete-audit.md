# Soft delete + audit
- Added deleted_at to all 10 tables; replaced UNIQUE on slug/email/tag name with partial unique indexes (live rows only). Exclusion constraint and balances view filter deleted rows.
- Join tables keep their PK; re-adding does ON CONFLICT DO UPDATE SET deleted_at = NULL.
- Soft delete does not cascade (app-level). No auto-converting DELETE trigger, no *_live views, no RLS.
- audit_log: generic AFTER row trigger, actor via app.actor_id GUC, no FK to businesses, append-only trigger. Updates changing only updated_at are skipped. Large jsonb snapshots; no retention/partitioning.
- Soft-deleted payments are excluded from balances (judgment call).
- SQL not run against live Postgres.
