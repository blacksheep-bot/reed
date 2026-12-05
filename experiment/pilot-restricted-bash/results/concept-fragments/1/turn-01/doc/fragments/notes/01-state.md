# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) + short rationale.
- Done in one pass: reply fragments 01-05. Extras added: staff_services, staff_working_hours.
- Key design: uuid PKs, timestamptz, composite tenant FKs, gist EXCLUDE for no double-booking, price snapshot.
- Not tested against a live Postgres.
