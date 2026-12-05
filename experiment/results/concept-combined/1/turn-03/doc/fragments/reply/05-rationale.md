## Rationale

- **Tenancy via `business_id` everywhere.** Composite FKs `(business_id, x_id)` make it impossible for an appointment to link a staff member, service or customer from a different business. It also makes row-level security simple to add.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(staff_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `staff_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **Soft deactivation (`is_active`) over deletes** for staff and services, so historical appointments keep their references. Appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Payments are an append-only ledger.** Deposits, balance charges and refunds are separate rows in `payments`. A refund is a row pointing at the payment it reverses, so history is never edited and partial or multiple refunds work. Amounts are always positive; `kind` gives the direction.
- **Refund limits live in a trigger.** A CHECK can't see other rows, so `check_refund_total` locks the original payment and rejects refunds that exceed it, are in another currency, or target a payment that didn't succeed.
- **Provider IDs are unique.** `UNIQUE (provider, provider_ref)` makes webhook retries idempotent: insert, and on conflict update the status.
- **Tags are per business and many-to-many.** `tags` is unique on `(business_id, name)` with a `citext` name, so "VIP" and "vip" can't both exist. `customer_tags` uses composite FKs, so a customer can't get another business's tag. Tags are free-form labels with no built-in meaning; the schema doesn't enforce any behaviour from them. Tagging only customers is an assumption; the same join pattern works for appointments if you need it.
- **Left out for now:** time off and holidays (add a `staff_time_off` table with a `tstzrange`), customer login/auth, tax and tips, payouts to businesses, and recurring appointments. Use a trigger or app code for `updated_at`.
