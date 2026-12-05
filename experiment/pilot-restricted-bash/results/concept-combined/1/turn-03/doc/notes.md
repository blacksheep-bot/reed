Assumptions for the bookings schema: multi-tenant (business_id everywhere), single location per business, no payments/auth tables, UUID PKs, gist exclusion constraint for double-booking. Not yet asked: RLS, time-off table, locations.

Payments added: payments + refunds tables, refund-cap trigger, appointment_balances view. Assumed single generic processor (provider column), deposits are just payments on an appointment. No required-deposit amount yet (could add deposit_cents to services, snapshot on appointments). No payouts/fees/disputes. Added UNIQUE (business_id, id) to appointments.

Tags added: tags (per business, citext name, optional hex color) + customer_tags join table with composite FKs. Customers only, not other entities. No tag limits, no tag groups/categories, no audit of who applied a tag. Placed as reply/025-tags.md after core tables (needs customers).
