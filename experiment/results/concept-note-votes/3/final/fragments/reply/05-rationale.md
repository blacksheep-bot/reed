## Rationale

- **Tenant isolation:** `business_id` is on every table, and child tables use composite FKs like `(business_id, practitioner_id)`. A row can't reference a practitioner, service or customer from a different business. It also makes row-level security simple.
- **No double booking in the database:** the exclusion constraint on `practitioner_id` plus a time range rejects overlapping active appointments, even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **timestamptz for instants, `time` for working hours:** appointments are absolute moments. Weekly hours are wall-clock times interpreted in `businesses.timezone`, so DST is handled correctly.
- **Stored `ends_at`:** it is computed from duration (plus any buffer) at booking time. Later service edits don't move existing appointments, and range queries stay simple.
- **Price snapshot:** changing a service's price doesn't rewrite history.
- **Money as integer cents plus currency:** no float rounding.
- **UUID keys:** safe to expose in URLs and APIs. Swap to `bigint generated always as identity` if you prefer smaller indexes.
- **citext emails:** case-insensitive uniqueness without lowercasing in app code.
- **Customers per business:** the same person at two businesses gets two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need logins.
- **Recurring series are materialized:** each occurrence is a normal `appointments` row, so the overlap constraint, payments and cancellations need no special cases. The series stores only the rule. Local date plus `start_time` is converted in the business timezone, so a 9:00 weekly slot stays 9:00 across DST. A unique `(series_id, occurrence_date)` stops regeneration of cancelled or moved occurrences.
- **Payments are separate tables:** `payments` and `refunds` are append-only ledgers rather than columns on `appointments`. Partial and multiple refunds work, and each provider event keeps its own row. Money stays in integer cents, and the provider ID is unique to make webhooks idempotent.
- **Soft deletes plus audit log:** `deleted_at` keeps history and FKs intact, and uniqueness and the overlap constraint ignore deleted rows. Trigger-based auditing captures every writer, including webhooks and scripts, in the same transaction. The log has no FK to the data, so purges don't erase the history.
- **Not included (add as needed):** time off and holidays (`practitioners_time_off`), reminders and notifications, service categories, multiple locations.
