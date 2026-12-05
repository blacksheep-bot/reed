## Assumptions

- Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types and short rationale.
- Design choices: multi-tenant via business_id, composite FKs, uuid PKs, GiST exclusion constraint for double-booking, per-business customers.
- Schema SQL was not executed against a live Postgres; syntax written from knowledge only.
- Possible follow-ups: staff time off, payments, multi-service appointments, RLS policies.
