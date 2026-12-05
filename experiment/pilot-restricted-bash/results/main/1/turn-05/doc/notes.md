# Notes

- Task: Postgres schema for a bookings app (businesses, practitioners (renamed from staff), services, customers, appointments, payments). Answer is in reply.md.
- Assumptions: multi-tenant by business_id; customers scoped per business; single location; no auth tables.
- Extras added beyond the ask: practitioner_services, practitioner_working_hours, practitioner_time_off.
- Key design choice: GiST exclusion constraint on (practitioner_id, tstzrange) for active statuses. Needs btree_gist.
- Payments (added on request "deposits and refund"): payments + refunds tables, services.deposit_cents, appointments.deposit_cents snapshot. Provider assumed Stripe (default text, not enforced). Refund cap via trigger. Refund policy (time windows) deliberately left to app code. payments.status refund states set by app.
- Tags (added on request "tagging system so customers can be tagged"): tags + customer_tags, per-business, citext name, composite FKs. Only customers taggable (assumption); not run against Postgres.
- Multi-tenant request: audit found only practitioner_working_hours and practitioner_time_off lacked business_id; added with composite FKs to practitioners(business_id,id). All other tables already scoped. Global uniques (provider ids) left global on purpose. RLS not added.
- Not executed against a live Postgres; syntax written from knowledge only.
