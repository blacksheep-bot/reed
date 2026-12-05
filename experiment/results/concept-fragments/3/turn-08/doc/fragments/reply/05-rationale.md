## Rationale

- **Tenant isolation by construction.** Every table carries `business_id` (including `practitioners_working_hours`, and `payments` refunds now point at their deposit via a composite FK), and composite FKs `(business_id, x_id)` make it impossible to link, say, a customer from one business to a practitioner from another. It also makes row-level security simple.
- **No double booking at the database level.** The `EXCLUDE USING gist` constraint rejects overlapping `pending`/`confirmed` appointments for a practitioner, even under concurrent requests. Cancelled and completed rows are excluded, so slots free up on cancellation.
- **`timestamptz` for instants, `time` for working hours.** Appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled in the app when generating slots.
- **Price and currency are snapshotted** on the appointment, so later service price changes don't rewrite history.
- **Soft deletes everywhere** via `deleted_at`, separate from `active` (which just hides a practitioner or service from booking). Uniqueness uses partial indexes on live rows. Appointments reference practitioners and services with no cascade on purpose.
- **Audit log is trigger-based and append-only,** so no code path can forget to write it. It stores old and new row as `jsonb`, the actor from a transaction-local setting, and distinguishes `soft_delete` and `restore` from plain updates.
- **Customers are per-business**, not global accounts. A person visiting two businesses is two rows, which avoids cross-tenant data sharing. Add a `users` table later if customers need logins.
- **UUID keys** are safe to expose in URLs. Swap to `bigint identity` if you prefer smaller indexes.
- **Not included (add as needed):** time-off/blackout dates, multiple locations, full RRULE support (e.g. "2nd Tuesday"), reminders/notifications, an `updated_at` trigger.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows with positive amounts, and balances are derived. This keeps an audit trail and makes partial and multiple refunds natural. The cap on total refunds per deposit is enforced in application code under a row lock.
- **Recurring appointments are rules plus materialized rows.** The series stores the rule in wall-clock time, and occurrences are real appointments. Overlap prevention, payments and audit need no special cases, and one-off edits are just edits. `(series_id, occurrence_date)` keeps generation idempotent.
