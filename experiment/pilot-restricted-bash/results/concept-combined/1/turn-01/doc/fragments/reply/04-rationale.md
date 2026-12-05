## Rationale

- **Tenant isolation in the schema.** Child tables carry `business_id`, and composite FKs `(business_id, id)` make it impossible to book a staff member, service or customer from a different business.
- **No double-booking by constraint.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for one staff member at the database level. This avoids races that app-level checks miss. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are wall-clock times interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price snapshot on appointments.** Editing a service's price later doesn't rewrite history. `ends_at` is stored (start plus duration) for the same reason: changing a service's duration doesn't move past bookings.
- **`staff_services` join table.** Many-to-many: not every staff member does every service.
- **Customers scoped per business.** The same person can be a customer of several businesses without cross-tenant data sharing. Email is `citext`, so uniqueness is case-insensitive.
- **UUID primary keys** are safe to expose in URLs. Small internal tables (working hours) use identity bigints.
- **Soft state, not deletes.** `is_active` on staff and services, and `status` on appointments, keep history intact. Cascades only apply when a whole business is removed.
- **Not included (add as needed):** time-off or exceptions table, staff login/users, payments, reminders/notifications, multiple locations, and Row Level Security policies keyed on `business_id`.
