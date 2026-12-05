# Design assumptions
- Multi-tenant (business_id everywhere), Postgres 13+ (gen_random_uuid built in), needs btree_gist and citext.
- Buffers between appointments and user logins deliberately left out; offer if asked.
- Weekday convention: 0 = Sunday.
- Payments: ledger of deposit/refund rows, provider-agnostic (provider + provider_ref). Refund cap via trigger on INSERT only; a status update to succeeded on a refund is not re-checked. Partial refunds allowed. Deposit amount comes from services.deposit_cents, snapshotted on appointments.
- Tenancy audit done: all tables have business_id with composite FKs (working_hours, time_off, payments.refunds_payment_id were added). Row-level security (RLS) not added; offer if asked.
- Soft deletes: `deleted_at` on ALL tables incl. payments and join tables (user said "everything"). Unique rules on slug/email are partial (live rows only); `(business_id, id)` unique keys stay full for composite FKs; payments `(provider, provider_ref)` stays full (webhook idempotency). No cascading of soft deletes, no `active_*` views, no RLS; offer if asked.
- Audit log: single `audit_log` table + generic AFTER row trigger `audit_row()` on every table (join tables pass PK cols as trigger args). Full old/new jsonb row images (PII like customer email/notes is copied in; mention for GDPR erasure). Actor via `set_config('app.actor', ..., true)`. Append-only via triggers (a superuser/owner can still drop them). Tested on Postgres 16 (schema loads; partial uniques, soft_delete/restore actions, no-op skip, append-only all verified). Restoring a soft-deleted row can fail if a live row now owns its email/slug/name.

# Recurring appointments
- Design: `appointment_series` (rule: daily/weekly/monthly, interval_count, weekdays 0=Sun, local first_date + start_time, until_date XOR max_count) + materialised `appointments` rows with `series_id` + `occurrence_date`; `UNIQUE (series_id, occurrence_date)` makes generation idempotent.
- `generate_series_occurrences(series, through_date)` uses ON CONFLICT DO NOTHING (covers unique and exclusion clashes) and returns created true/false per date. Price/deposit snapshot from the service at generation time; status 'confirmed'. Weeks start Sunday. Monthly skips months lacking the day (RRULE-like).
- Tested on Postgres 16: DST shift (08:00 -> 07:00 UTC across 2027-03-28), cancelled occurrence not recreated, biweekly + max_count, monthly on the 31st, audit trigger fires. Overlap-clash skip path not explicitly tested.
- Not done (offer if asked): editing whole series in place, "this and following" edits beyond the cancel example, a scheduled job to extend open-ended series, `count` with skipped dates counts them toward max_count.

# Indexes section
- Added reply/057-indexes.md: table by query pattern + 4 new partial indexes (upcoming appts, open series, working hours, practitioner_services by service). Existing indexes stay defined beside their tables.
- New index DDL NOT tested on Postgres. Not done: indexes on child-side composite FKs, trigram/name search on customers.
