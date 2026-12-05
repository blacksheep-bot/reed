# Assumptions for bookings schema

- User asked for Postgres schema: businesses, practitioners, services, customers, appointments, with columns/types and a short rationale.
- I added practitioner_services, practitioner_working_hours, practitioner_time_off as supporting tables.
- Assumed multi-tenant (business_id everywhere), uuid PKs, one service per appointment, no auth.
- Reply is split into fragments 01-05; rationale is the last section.
- Multi-tenant pass: business_id added to practitioner_working_hours, practitioner_time_off, practitioner_services; composite FKs everywhere incl. payments.refund_of; RLS suggested in rationale. `businesses` is the tenant root (no business_id). Unique-constraint scoping (slug stays global for public URLs; payments.idempotency_key now per business; provider ids stay global).
- Tags were added then dropped by user (no tagging system); tags, customer_tags removed everywhere.
- Payments added (reply/045-payments.md): single `payments` ledger with kind deposit/balance/refund, gateway-agnostic (Stripe as example), deposit amount on appointments. No gateway chosen by user; no tax/invoicing; refund policy fields on businesses are a suggestion.
- Soft delete + audit added (reply/048-soft-delete-audit.md): deleted_at/deleted_by on all tables, partial unique indexes, surrogate PK on practitioner_services, audit_log via row triggers (actor from app.user_id). audit_log itself is exempt. Assumed 'everything' = all tables; payments flagged as ledger exception in spirit. Did not rewrite the earlier table sections; the new section lists the changes.
- Recurring appointments added (reply/047-recurring.md): appointment_series rule table + materialised appointments (series_id, occurrence_date), generation job with rolling horizon, conflicts table, split-series for "this and following". Daily/weekly/monthly only (no RRULE, no yearly). Assumed one deposit policy left open. New tables should get soft delete/audit like the rest (stated in the section).
- Indexes section added (reply/049-indexes.md) before rationale; replaces per-section index notes (they now point to it). Partial indexes WHERE deleted_at IS NULL.
- Changelog section added (reply/06-changelog.md, last). Request history lives in sessions/exp/replies/*.md (each has a Prompt section); use it to answer questions about earlier requests. Order: schema, payments, tagging (dropped), multi-tenant, rename, soft delete/audit, drop tags, recurring, indexes.
