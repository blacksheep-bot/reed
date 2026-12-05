# Notes
- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
- Follow-up: "Add payments. We take deposits and can refund." -> added payments + refunds tables, payment_status/refund_status enums, deposit_cents on services and appointments.
- Assumptions: single location per business, customers scoped per business, no auth tables, Postgres 12+ (identity columns, btree_gist, citext). Payments: one PSP (provider text column), deposits only (no balance/tip/payout tracking), refunds only against a payment, cap enforced in app (not DB).
- Added extras beyond the five asked tables: staff_services, staff_availability (needed for a usable model).
- Not verified by running against a live Postgres instance.
- Follow-up: "Add a tagging system so customers can be tagged." -> added tags + customer_tags (per-business tags, composite FKs, cascade). Assumed customers only (not appointments/staff); no tag categories/hierarchy. Not run against Postgres.
