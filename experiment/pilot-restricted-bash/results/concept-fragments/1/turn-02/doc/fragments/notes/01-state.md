# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) + short rationale.
- Reply fragments 01-05. Extras: staff_services, staff_working_hours.
- Key design: uuid PKs, timestamptz, composite tenant FKs, gist EXCLUDE for no double-booking, price snapshot.
- Follow-up "add payments (deposits + refunds)": added 045-payments.md (payments table, refund guard trigger, net query), services.deposit_cents, appointments.deposit_cents + UNIQUE(business_id,id). Rationale updated.
- Assumed: provider-agnostic (provider/provider_ref), deposit only, no balance payments. Not tested against a live Postgres.
