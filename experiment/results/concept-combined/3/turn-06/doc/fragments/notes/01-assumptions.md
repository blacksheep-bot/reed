# Assumptions
- Initial request: schema for bookings app (businesses, practitioners, services, customers, appointments) with column types + short rationale.
- Assumed: single location per business, customers scoped per business, uuid PKs, cents for money, Postgres 12+ (btree_gist exclusion).
- Added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off.
