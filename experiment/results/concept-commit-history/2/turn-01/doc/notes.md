# Notes
- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
- Assumptions: single location per business, customers scoped per business, no auth/payments tables, Postgres 12+ (identity columns, btree_gist, citext).
- Added extras beyond the five asked tables: staff_services, staff_availability (needed for a usable model).
- Not verified by running against a live Postgres instance.
