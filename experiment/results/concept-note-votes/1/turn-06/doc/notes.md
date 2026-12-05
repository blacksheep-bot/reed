# Assumptions for bookings schema

- User asked for Postgres schema: businesses, practitioners, services, customers, appointments, with columns/types and a short rationale.
- I added practitioner_services, practitioner_working_hours, practitioner_time_off as supporting tables.
- Assumed multi-tenant (business_id everywhere), uuid PKs, one service per appointment, no auth.
- Reply is split into fragments 01-05; rationale is the last section.
- Multi-tenant pass: business_id added to practitioner_working_hours, practitioner_time_off, practitioner_services; composite FKs everywhere incl. payments.refund_of; RLS suggested in rationale. `businesses` is the tenant root (no business_id). Unique-constraint scoping (slug stays global for public URLs; payments.idempotency_key now per business; provider ids stay global).
- Tags added (reply/035-tags.md): per-business `tags` + `customer_tags` join; customers only, no tagging of other entities, no system tags.
- Payments added (reply/045-payments.md): single `payments` ledger with kind deposit/balance/refund, gateway-agnostic (Stripe as example), deposit amount on appointments. No gateway chosen by user; no tax/invoicing; refund policy fields on businesses are a suggestion.
- Soft delete + audit added (reply/048-soft-delete-audit.md): deleted_at/deleted_by on all tables, partial unique indexes, surrogate PKs on the two join tables, audit_log via row triggers (actor from app.user_id). audit_log itself is exempt. Assumed 'everything' = all tables; payments flagged as ledger exception in spirit. Did not rewrite the earlier table sections; the new section lists the changes.
