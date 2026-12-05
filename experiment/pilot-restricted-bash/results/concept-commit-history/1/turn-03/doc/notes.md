# Notes

- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types and short rationale.
- Assumptions: multi-tenant SaaS, single location per business, customers scoped per business, Postgres 12+ (identity columns, btree_gist).
- Added beyond the five asked tables: staff_services, staff_availability, staff_time_off (needed for scheduling).
- Not covered: reminders, recurring appointments, auth, stored payment methods.
- Payments: ledger table `payments` (kind deposit/refund, refund_of FK, positive amounts). Deposit set per service (`services.deposit_cents`), snapshotted on appointments. Provider assumed generic (Stripe-like); idempotency via unique (provider, provider_ref).
- Over-refund limit left to app lock/trigger, not a constraint. Cancellation refund policy (windows, who decides) not modelled.
- SQL not run against a database.
- Tagging: "customers can be tagged" read as tags on customers only. `tags` (per business, unique citext name, optional hex color) + `customer_tags` join. Generalizing to appointments/other entities not done; would need another join table.
- Weekday convention: 0 = Sunday.
