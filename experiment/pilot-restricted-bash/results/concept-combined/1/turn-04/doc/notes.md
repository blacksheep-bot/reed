Assumptions for the bookings schema: multi-tenant (business_id everywhere), single location per business, no auth tables, UUID PKs, gist exclusion constraint for double-booking. Not yet asked: RLS, time-off table, locations.

Multi-tenant pass (2026-12-05): audited every table. Fixed staff_working_hours (added business_id + composite FK), appointment_balances view (exposes business_id, joins scoped), refund trigger (scoped), secondary indexes now lead with business_id. Left join-table PKs as-is (staff_services, customer_tags: still unique, composite FKs enforce tenant). Appointment EXCLUDE stays on staff_id (UUID, globally unique). RLS deliberately NOT added; listed under "not included" in rationale. Offer it as a follow-up.

Payments added: payments + refunds tables, refund-cap trigger, appointment_balances view. Assumed single generic processor (provider column), deposits are just payments on an appointment. No required-deposit amount yet (could add deposit_cents to services, snapshot on appointments). No payouts/fees/disputes. Added UNIQUE (business_id, id) to appointments.

Tags added: tags (per business, citext name, optional hex color) + customer_tags join table with composite FKs. Customers only, not other entities. No tag limits, no tag groups/categories, no audit of who applied a tag. Placed as reply/025-tags.md after core tables (needs customers).
