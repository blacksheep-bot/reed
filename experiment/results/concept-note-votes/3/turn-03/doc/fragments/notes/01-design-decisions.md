# Bookings schema: decisions
- Task: Postgres schema for businesses, staff, services, customers, appointments, plus short rationale.
- Chose multi-tenant with business_id everywhere and composite FKs; exclusion constraint (btree_gist) for overlaps; UUID PKs; citext emails.
- Extras added: staff_services, staff_working_hours. Left out: time off, locations.
- Possible follow-ups: RLS policies, availability query, migrations as one SQL file.
- Payments added (deposits + refunds): payments/refunds tables, services.deposit_cents, appointments.deposit_cents snapshot. Refund total <= payment enforced by trigger. Provider-agnostic (provider + provider_payment_id). Not modeled: balance/tip payments beyond kind column, payouts, disputes.
- Customer tags added: tags (per-business, citext name unique) + customer_tags join with composite FKs. Only customers taggable; extend to appointments if asked.
