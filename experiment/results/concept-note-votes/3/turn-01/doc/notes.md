# Bookings schema: decisions
- Task: Postgres schema for businesses, staff, services, customers, appointments, plus short rationale.
- Chose multi-tenant with business_id everywhere and composite FKs; exclusion constraint (btree_gist) for overlaps; UUID PKs; citext emails.
- Extras added: staff_services, staff_working_hours. Left out: time off, payments, locations.
- Possible follow-ups: RLS policies, availability query, migrations as one SQL file.
