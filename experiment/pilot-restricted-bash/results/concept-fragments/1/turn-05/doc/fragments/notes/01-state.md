# Notes
- Task: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) + short rationale.
- Reply fragments 01-05. Extras: practitioner_services, practitioner_working_hours.
- Follow-up "rename staff to practitioners everywhere": table/column/index/role/prose renamed (staff_id -> practitioner_id); fragment file renamed to 02-businesses-practitioners.md. Older notes below may still say "staff" (historical).
- Key design: uuid PKs, timestamptz, composite tenant FKs, gist EXCLUDE for no double-booking, price snapshot.
- Follow-up "add payments (deposits + refunds)": added 045-payments.md (payments table, refund guard trigger, net query), services.deposit_cents, appointments.deposit_cents + UNIQUE(business_id,id). Rationale updated.
- Follow-up "add tagging for customers": added 035-customer-tags.md (tags, customer_tags, query) + rationale bullet. Customers only; not tested on live Postgres.
- Follow-up "make multi-tenant, every table scoped": schema was already mostly tenant-scoped; added business_id + composite FKs to practitioner_working_hours and practitioner_services (the only ones missing). Intro and rationale updated. Not tested on live Postgres. RLS policies not added (not asked).
- Assumed: provider-agnostic (provider/provider_ref), deposit only, no balance payments. Not tested against a live Postgres.
