# Bookings schema: decisions
- Task: Postgres schema for businesses, practitioners, services, customers, appointments, plus short rationale.
- Chose multi-tenant with business_id everywhere and composite FKs; exclusion constraint (btree_gist) for overlaps; UUID PKs; citext emails.
- Extras added: practitioners_services, practitioners_working_hours. Left out: time off, locations.
- Possible follow-ups: RLS policies, availability query, migrations as one SQL file.
- Payments added (deposits + refunds): payments/refunds tables, services.deposit_cents, appointments.deposit_cents snapshot. Refund total <= payment enforced by trigger. Provider-agnostic (provider + provider_payment_id). Not modeled: balance/tip payments beyond kind column, payouts, disputes.
- Multi-tenant pass: audited all tables (all have business_id + composite FKs), added UNIQUE(business_id,id) on appointments, business_id in refund trigger lookups and appointments index, new 048-rls.md with RLS policies (set_config app.business_id). Webhook/slug lookups need definer functions.
- Soft delete + audit pass: new 049-soft-delete-audit.md. deleted_at on all tables via DO block, app role has DELETE revoked, partial unique indexes (shown for customers email; repeat for practitioners/slug), overlap constraint excludes deleted. Provider ids stay globally unique. audit_log via AFTER row triggers (jsonb old/new, actor from app.actor_id), RLS select+insert only. Did not add deleted_at rows to each column table; intro points to the section. Not done: live-row views, partitioning.

- Tagging system dropped at user request (removed tags/customer_tags everywhere). Do not re-add.
