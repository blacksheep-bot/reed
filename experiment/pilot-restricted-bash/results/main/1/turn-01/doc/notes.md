# Notes

- Task: Postgres schema for a bookings app (businesses, staff, services, customers, appointments). Answer is in reply.md.
- Assumptions: multi-tenant by business_id; customers scoped per business; single location; no payments or auth tables.
- Extras added beyond the ask: staff_services, staff_working_hours, staff_time_off.
- Key design choice: GiST exclusion constraint on (staff_id, tstzrange) for active statuses. Needs btree_gist.
- Not executed against a live Postgres; syntax written from knowledge only.
