# Notes

- Task: Postgres schema for a bookings app (businesses, practitioners (renamed from staff), services, customers, appointments, payments). Answer is in reply.md.
- Assumptions: multi-tenant by business_id; customers scoped per business; single location; no auth tables.
- Extras added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off.
- Key design choice: GiST exclusion constraint on (practitioner_id, tstzrange) for active statuses. Needs btree_gist.
- Payments (added on request "deposits and refund"): payments + refunds tables, services.deposit_cents, appointments.deposit_cents snapshot. Provider assumed Stripe (default text, not enforced). Refund cap via trigger. Refund policy (time windows) deliberately left to app code. payments.status refund states set by app.
- Tags: added earlier, then dropped on user request ("we're not doing that"). tags/customer_tags removed from schema, audit/soft-delete trigger list and rationale. Soft-delete now covers 10 tables, not 12.
- Multi-tenant request: audit found only practitioner_working_hours and practitioner_time_off lacked business_id; added with composite FKs to practitioners(business_id,id). All other tables already scoped. Global uniques (provider ids) left global on purpose. RLS not added.
- Soft delete + audit (request "soft deletes to everything, and an audit log"): deleted_at on all 12 tables; uniques converted to partial indexes (live rows); join tables lost PKs (partial unique idx); provider ids/idempotency keys stay globally unique; BEFORE DELETE trigger converts DELETE to soft delete (bypass app.hard_delete='on'); no cascade of soft deletes (documented, app responsibility); audit_log table + generic audit_row() trigger, actor via app.actor_id; audit_log immutable, no FKs. Known gaps: audit_log TRUNCATE trigger is statement-level so fine, but erasure of PII in audit_log needs bypass not built; no partitioning. Untested.
- Not executed against a live Postgres; syntax written from knowledge only.
