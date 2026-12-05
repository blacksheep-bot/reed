# Notes

- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types and short rationale.
- Assumptions: multi-tenant SaaS, single location per business, customers scoped per business, Postgres 12+ (identity columns, btree_gist).
- Added beyond the five asked tables: staff_services, staff_availability, staff_time_off (needed for scheduling).
- Not covered: payments, reminders, recurring appointments, auth.
- Weekday convention: 0 = Sunday.
