Assumptions for bookings schema reply: single-location businesses, one practitioner per appointment, prices in cents, identity bigint PKs, deposits taken and refunded via a payments ledger (no gateway integration code). Not yet covered: time off, recurrence, locations, full-balance payments. Payments added as fragment 05-payments.md.

Multi-tenant pass (2026-12-05): added business_id to practitioners_working_hours, practitioners_services; all inter-table FKs composite (business_id, id); new fragment 01b-tenant-isolation.md with RLS.

Soft delete + audit pass (2026-12-05): added 07-soft-deletes.md and 08-audit-log.md (before rationale). Design: nullable deleted_at/deleted_by on every table, partial uniques, DELETE trigger converts to soft delete, single audit_log table via generic AFTER trigger with app.actor_id GUC. Did not rewrite the individual table fragments (02-05); the column and index changes are described in 07 instead. Possible follow-up: add deleted_at rows to each table fragment.
Customer tags dropped by user request (2026-12-05); do not reintroduce.

Recurrence pass (2026-12-05): added 04b-recurring.md (appointment_series + series_id/occurrence_date/is_exception on appointments, materialized occurrences, local-time DST-safe). Not yet folded into 07-soft-deletes table list or 08-audit-log trigger list; mentioned in 04b only. Possible follow-up: exdates table, RRULE strings, time off.

Changelog added (2026-12-05) as reply/09-changelog.md, last in order. Source: replies/ dir holds each prompt; update the changelog with each new request.

Indexes pass (2026-12-05): added 05b-indexes.md (query-pattern table + new partial indexes). Not folded into 06-rationale.
