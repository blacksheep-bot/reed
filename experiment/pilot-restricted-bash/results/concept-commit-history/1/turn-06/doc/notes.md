# Notes

- Request: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types and short rationale.
- Assumptions: multi-tenant SaaS, single location per business, customers scoped per business, Postgres 12+ (identity columns, btree_gist).
- Added beyond the five asked tables: practitioner_services, practitioner_availability, practitioner_time_off (needed for scheduling).
- Not covered: reminders, recurring appointments, auth, stored payment methods.
- Payments: ledger table `payments` (kind deposit/refund, refund_of FK, positive amounts). Deposit set per service (`services.deposit_cents`), snapshotted on appointments. Provider assumed generic (Stripe-like); idempotency via unique (provider, provider_ref).
- Over-refund limit left to app lock/trigger, not a constraint. Cancellation refund policy (windows, who decides) not modelled.
- SQL not run against a database.
- Tagging: "customers can be tagged" read as tags on customers only. `tags` (per business, unique citext name, optional hex color) + `customer_tags` join. Generalizing to appointments/other entities not done; would need another join table.
- Multi-tenant pass: schema was already mostly scoped; added business_id + composite FK to practitioner_availability and practitioner_time_off, tenant-leading indexes, RLS loop (app.business_id GUC). payments has business_id already. RLS/DO block not run. `businesses` itself is the tenant root, no business_id.
- Weekday convention: 0 = Sunday.
- Rename: "staff" -> "practitioners" everywhere (table `practitioners`, `practitioner_id` columns, `practitioner_*` tables, role value 'practitioner'). Older snapshots in replies/ keep the old name as history.
