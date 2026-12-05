# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
- Delivered in reply.md. Added extras: staff_working_hours, staff_services (join).
- Assumptions: multi-tenant by business_id; customers scoped per business; cents for money; no auth/payments; no external sources used.
- Possible follow-ups: time off table, RLS policies, recurring appointments, full runnable DDL.
