# Soft delete + audit log assumptions
- Request: "Add soft deletes to everything, and an audit log."
- Read "everything" literally: deleted_at on all 13 tables incl. join tables, payments and refunds. For money tables it is hide-only, and net-paid sums ignore it (deliberate; payments section previously said "never deleted").
- Assumed: soft delete does not cascade; app role has no DELETE grant; hard delete only via admin purge job.
- Assumed: join tables keep natural PKs and restore by clearing deleted_at (no surrogate id).
- Assumed: audit via AFTER row triggers with whole-row jsonb old/new, actor from `app.actor_id` / `app.actor_type` / `app.request_id` settings, alongside `app.business_id`.
- Tag assignments FKs changed from ON DELETE CASCADE to NO ACTION.
- Not decided: retention period for soft-deleted rows and the audit log, GDPR redaction of audit old_data, whether to read via *_live views, whether to block deleting a parent that has live children at DB level (needs triggers).
- Not run against a real Postgres; SQL is unverified. `security_invoker` views need PG15+.
