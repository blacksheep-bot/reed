Assumptions for the bookings schema: multi-tenant (business_id everywhere), single location per business, no payments/auth tables, UUID PKs, gist exclusion constraint for double-booking. Not yet asked: RLS, time-off table, locations.

Payments added: payments + refunds tables, refund-cap trigger, appointment_balances view. Assumed single generic processor (provider column), deposits are just payments on an appointment. No required-deposit amount yet (could add deposit_cents to services, snapshot on appointments). No payouts/fees/disputes. Added UNIQUE (business_id, id) to appointments.
