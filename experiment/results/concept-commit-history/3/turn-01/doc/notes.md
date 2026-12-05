# Notes
- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments), tables with columns/types plus short rationale.
- Assumptions: multi-tenant SaaS; one service per appointment; customers scoped per business; no auth/payments.
- Added staff_services and staff_working_hours as supporting tables (not requested explicitly).
- Needs btree_gist and citext extensions.
