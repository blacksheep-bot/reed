## Rationale

- **Tenant isolation in the schema.** Child tables carry `business_id` and use composite FKs `(business_id, id)`, so an appointment can't link a staff member, service or customer from a different business. This also makes row-level security simple.
- **Exclusion constraint over app-level checks.** The `EXCLUDE ... gist` constraint makes double-booking impossible even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **Snapshots on appointments.** `ends_at`, `price_cents` and `currency` are copied at booking time. Later edits to a service won't rewrite history.
- **`timestamptz` plus a business timezone.** Instants are stored in UTC. Recurring working hours are local `time` values interpreted in `businesses.timezone`, which keeps them correct across DST.
- **Money as integer cents** avoids float rounding. Currency is stored per row.
- **`staff_services` join table** lets each provider offer a subset of services, with optional price overrides.
- **Customers per business.** The same person at two businesses is two rows. This avoids cross-tenant data sharing. A global identity can be added later.
- **Text + CHECK for status** is easier to evolve than a Postgres enum, since adding a value is a constraint change rather than a type migration.
- **Left out on purpose:** payments, recurring appointments, multi-service bookings, reminders and auth/users. A `appointment_services` join table is the usual next step if one booking needs several services.
