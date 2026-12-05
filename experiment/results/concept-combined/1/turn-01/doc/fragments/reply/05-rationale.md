## Rationale

- **Tenancy via `business_id` everywhere.** Composite FKs `(business_id, x_id)` make it impossible for an appointment to link a staff member, service or customer from a different business. It also makes row-level security simple to add.
- **No double booking in the database.** The `EXCLUDE ... USING gist` constraint on `(staff_id, time range)` stops overlapping bookings even under concurrent inserts. It is scoped to `pending`/`confirmed`, so cancelled slots can be rebooked.
- **`timestamptz` plus a business timezone.** Appointments are stored as absolute instants. `businesses.timezone` is only used for display and for interpreting `staff_hours`, which are local wall-clock times and so survive DST changes.
- **Money as integer cents plus currency.** This avoids float errors. `appointments.price_cents` is a snapshot, so later service price changes don't rewrite history.
- **Stored `ends_at`.** It is computed from `duration_minutes` at booking time, so editing a service later doesn't shift existing appointments. Use `buffer_minutes` when computing availability, or fold it into `ends_at` if buffers should block the calendar.
- **UUID keys.** Safe to expose in URLs and easy to generate client-side. Swap to `bigint GENERATED ALWAYS AS IDENTITY` if you prefer compact indexes.
- **Soft deactivation (`is_active`) over deletes** for staff and services, so historical appointments keep their references. Appointment FKs deliberately have no `ON DELETE CASCADE`.
- **`citext` emails** with `UNIQUE (business_id, email)`. A customer is per business, not global. Multiple NULL emails are allowed, so walk-ins without an email work.
- **Left out for now:** time off and holidays (add a `staff_time_off` table with a `tstzrange`), customer login/auth, payments, and recurring appointments. Use a trigger or app code for `updated_at`.
