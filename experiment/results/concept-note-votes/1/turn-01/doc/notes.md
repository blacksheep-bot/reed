# Assumptions for bookings schema

- User asked for Postgres schema: businesses, staff, services, customers, appointments, with columns/types and a short rationale.
- I added staff_services, staff_working_hours, staff_time_off as supporting tables.
- Assumed multi-tenant (business_id everywhere), uuid PKs, one service per appointment, no payments/auth.
- Reply is split into fragments 01-05; rationale is the last section.
