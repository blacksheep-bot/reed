# Notes

- Request: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types and short rationale.
- Assumptions: multi-tenant SaaS, single location per business, customers scoped per business, Postgres 12+ (identity columns, btree_gist).
- Added beyond the five asked tables: practitioner_services, practitioner_availability, practitioner_time_off (needed for scheduling).
- Not covered: reminders, auth, stored payment methods.
- Recurring: `appointment_series` (rule in local time) + materialized appointments via series_id/original_starts_at. Generator job not written; no RRULE/exdate support, simple freq/interval/by_weekday/until|count. Monthly = same day-of-month as first_date (short months behavior undefined, decide in generator). Soft-delete/audit request earlier was never applied; not part of the schema.
- Payments: ledger table `payments` (kind deposit/refund, refund_of FK, positive amounts). Deposit set per service (`services.deposit_cents`), snapshotted on appointments. Provider assumed generic (Stripe-like); idempotency via unique (provider, provider_ref).
- Over-refund limit left to app lock/trigger, not a constraint. Cancellation refund policy (windows, who decides) not modelled.
- SQL not run against a database.
- Tagging was added then dropped at user's request ("we're not doing that"). No tags/customer_tags tables; don't re-add.
- Multi-tenant pass: schema was already mostly scoped; added business_id + composite FK to practitioner_availability and practitioner_time_off, tenant-leading indexes, RLS loop (app.business_id GUC). payments has business_id already. RLS/DO block not run. `businesses` itself is the tenant root, no business_id.
- Indexes section: pattern -> index table. Added two indexes: appointments (practitioner_id, starts_at) and practitioner_services (business_id, service_id, practitioner_id). Not run against a DB.
- Weekday convention: 0 = Sunday.
- Rename: "staff" -> "practitioners" everywhere (table `practitioners`, `practitioner_id` columns, `practitioner_*` tables, role value 'practitioner'). Older snapshots in replies/ keep the old name as history.
