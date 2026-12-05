## Context
Request: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
Decisions: multi-tenant via business_id + composite FKs, gist exclusion for double-booking, uuid PKs, timestamptz, cents.
Added staff_services and staff_hours beyond the 5 requested tables. Not tested against a live Postgres.
