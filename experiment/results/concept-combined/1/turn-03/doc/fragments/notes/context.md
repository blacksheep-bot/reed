## Context
Request 1: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
Decisions: multi-tenant via business_id + composite FKs, gist exclusion for double-booking, uuid PKs, timestamptz, cents.
Added staff_services and staff_hours beyond the 5 requested tables.
Request 2: "Add payments. We take deposits and can refund." Added services.deposit_cents, appointments.deposit_cents (snapshot),
payments ledger (kind deposit/charge/refund, refund_of self-FK, positive amounts), refund-limit trigger, appointment_balances view.
Assumed: single provider-agnostic ledger, no tax/tips/payouts. Deposit-refund policy left to app code.
Nothing tested against a live Postgres.
Request 3: "Add a tagging system so customers can be tagged." Added tags (per business, citext name, optional color) and customer_tags join table with composite FKs.
Assumed: customers only (not appointments/staff), free-form tags, no tag categories. Not tested against a live Postgres.
