# Notes

- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments), tables with columns/types + short rationale.
- Assumptions: single-location businesses, customers scoped per business, no auth/payments, bigint identity PKs.
- Added beyond the ask: staff_services, staff_working_hours, staff_time_off (needed for availability).
- Not executed against a real Postgres; DDL written from knowledge. Needs extensions citext and btree_gist.
