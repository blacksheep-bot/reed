# Assumptions
- Initial request: schema for bookings app (businesses, staff, services, customers, appointments) with column types + short rationale.
- Assumed: single location per business, customers scoped per business, uuid PKs, cents for money, Postgres 12+ (btree_gist exclusion).
- Added beyond the ask: staff_services, staff_working_hours, staff_time_off.
