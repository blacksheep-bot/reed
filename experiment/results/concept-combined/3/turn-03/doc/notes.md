# Assumptions
- Initial request: schema for bookings app (businesses, staff, services, customers, appointments) with column types + short rationale.
- Assumed: single location per business, customers scoped per business, uuid PKs, cents for money, Postgres 12+ (btree_gist exclusion).
- Added beyond the ask: staff_services, staff_working_hours, staff_time_off.

# Payments assumptions
- Request: "Add payments. We take deposits and can refund."
- Assumed: external provider (Stripe-like), partial refunds allowed, deposits per service (services.deposit_cents), refund cap enforced via row lock in txn.
- Not decided: cancellation refund policy (windows), balance collection, payouts/fees.

# Tags assumptions
- Request: "Add a tagging system so customers can be tagged."
- Assumed: tags are per business (not global), many-to-many via customer_tag_assignments, free-form names (case-insensitive unique), optional color, flat (no hierarchy/categories).
- Assumed hard delete of tags/assignments (cascade); no soft delete since tags carry no money/history.
- Not decided: tagging other entities (appointments, staff), tag limits per customer, auto-tagging rules, whether staff roles restrict who can manage tags.
- Not run against a real Postgres; SQL is unverified.
