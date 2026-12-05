## Rationale

- **Multi-tenancy via `business_id` everywhere.** Every table except `businesses` itself (the tenant root) has a `NOT NULL business_id`, including join tables and `practitioner_working_hours`. The `appointment_balances` view exposes it too, so always filter by it. and composite FKs `(business_id, x_id)` make it impossible for an appointment to reference another tenant's practitioner, service or customer. It also gives a simple hook for row-level security.
- **UUID primary keys.** Safe to expose in URLs and APIs, with no enumeration. Swap to `bigint identity` if you prefer smaller indexes.
- **`timestamptz` for all instants, IANA timezone per business.** Store UTC, convert for display. Working hours are local `time` values, resolved against `businesses.timezone` so DST is handled correctly.
- **Overlap prevention in the database.** The `EXCLUDE` constraint with `tstzrange` stops double-booking even under concurrent requests. It ignores cancelled, completed and no-show rows, so those slots free up. If service buffers should block time, include them in `ends_at` or in the range expression.
- **Price and currency snapshot on the appointment.** Later changes to a service's price don't rewrite history. Money is integer minor units, not floats.
- **Duration is not duplicated beyond `starts_at`/`ends_at`.** `services.duration_minutes` is the default used to compute `ends_at` at booking time, and the appointment keeps its own end time.
- **`practitioner_services` join table** limits which practitioners can perform which services.
- **Customers are scoped per business**, so the same person at two businesses is two rows. This avoids cross-tenant data sharing. Add a global `users` table later if customers need a login across businesses.
- **Soft delete everywhere** (`deleted_at` on every table, see the next section). Rows are hidden, never removed, so historical appointments keep valid references. `is_active` stays as a separate "not bookable right now" flag. Appointment FKs have no cascade, which still blocks hard-deleting anyone with history.
- **Payments as an append-only ledger.** Deposits and refunds are rows in `payments`, never edited amounts. A trigger stops over-refunding, and idempotency keys plus unique provider refs make webhook retries safe.
- **Audit log is trigger-driven and append-only**, so no code path can forget to write it. It has no FK to `businesses`, so it outlives a purged tenant.
- **Recurring appointments are materialized.** A series stores the rule, and each occurrence is a normal `appointments` row. The overlap constraint, payments and single-visit edits then need no special cases, at the cost of a generator job to keep the horizon filled.
- **Not included (add as needed):** reminders and notifications, practitioner time off or blocked slots, and multiple locations.
