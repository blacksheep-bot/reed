## Assumptions

- Request: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types and short rationale.
- Design choices: multi-tenant via business_id, composite FKs, uuid PKs, GiST exclusion constraint for double-booking, per-business customers.
- Schema SQL was not executed against a live Postgres; syntax written from knowledge only.
- Possible follow-ups: practitioners time off, payments, multi-service appointments, RLS policies.
- Payments added (turn 2): `payments` + `refunds` ledger tables, `services.deposit_cents`. Provider-agnostic (provider/provider_ref columns); Stripe assumed as example only. Not executed against live Postgres. Over-refund limit is app-enforced, not a DB constraint. Refund policy (cutoff windows) not modeled.
- Customer tags added (turn 3): `tags` + `customer_tags`, customers only, per-business vocabulary, optional hex color. Not executed against live Postgres. Interpreted "customers can be tagged" as customers only.
- Multi-tenant pass (turn 4): added `business_id` + composite FK to `practitioner_working_hours`; `refunds.refunded_by` now composite FK; `UNIQUE (business_id,id)` moved inline into appointments; new `07-rls.md` with per-table RLS policies via `app.business_id` setting. Provider refs kept globally unique deliberately (webhooks arrive pre-tenant). RLS SQL not executed against live Postgres. `businesses` is the tenant root, so scoped by `id`.
