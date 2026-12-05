## Rationale

- **Tenant isolation in the schema.** Child tables carry `business_id`, and composite FKs `(business_id, id)` make it impossible to book a staff member, service or customer from a different business.
- **No double-booking by constraint.** The `EXCLUDE USING gist` constraint rejects overlapping active appointments for one staff member at the database level. This avoids races that app-level checks miss. Cancelled, completed and no-show rows are excluded so they don't block slots.
- **`timestamptz` for instants, `time` for recurring hours.** Appointments are absolute moments. Working hours are wall-clock times interpreted in `businesses.timezone`, so they stay correct across DST.
- **Price snapshot on appointments.** Editing a service's price later doesn't rewrite history. `ends_at` is stored (start plus duration) for the same reason: changing a service's duration doesn't move past bookings.
- **`staff_services` join table.** Many-to-many: not every staff member does every service.
- **Customers scoped per business.** The same person can be a customer of several businesses without cross-tenant data sharing. Email is `citext`, so uniqueness is case-insensitive.
- **UUID primary keys** are safe to expose in URLs. Small internal tables (working hours) use identity bigints.
- **Soft state, not deletes.** `is_active` on staff and services, and `status` on appointments, keep history intact. Cascades only apply when a whole business is removed.
- **Payments are an append-only ledger.** Deposits live in `payments`, refunds in `refunds` (many per payment, so partial refunds work). Balances are derived, never stored. A row-locking trigger stops concurrent refunds from exceeding the amount paid. Unique idempotency keys and processor ids make webhook retries safe. Amounts are integer cents.
- **Cancelling doesn't auto-refund.** Refund policy (e.g. deposit forfeited for late cancellations) belongs in app code: it inserts a `refunds` row, and the processor webhook flips it to `succeeded`.
- **Tags are a per-business vocabulary plus a join table.** Tags are rows, not a text array, so they can be renamed, coloured and listed in one place. Composite FKs keep a customer from carrying another business's tag. Names are `citext`, so "VIP" and "vip" can't both exist. Deleting a tag or customer cleans up its links.
- **Not included (add as needed):** tagging other entities (appointments, services), tag-based permissions, time-off or exceptions table, staff login/users, required-deposit amounts on services, payouts/fees/disputes, reminders/notifications, multiple locations, and Row Level Security policies keyed on `business_id`.
