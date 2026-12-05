# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) + short rationale.
- Assumptions: single-location businesses, multi-tenant by business_id, no auth/user tables, no payments.
- Added beyond request: staff_services, staff_working_hours, staff_time_off (needed for availability).
- SQL not executed against a live Postgres; written from knowledge (needs btree_gist, citext).
- Possible follow-ups: locations, RLS policies, payments, reminders.
