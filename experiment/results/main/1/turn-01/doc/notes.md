# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with rationale.
- Assumptions: multi-tenant by business_id; single location; one service per appointment; customers scoped per business; Postgres 12+ (btree_gist, citext extensions).
- Not verified by running against a live Postgres.
- reply.md holds the full answer; edit in place for follow-ups.
