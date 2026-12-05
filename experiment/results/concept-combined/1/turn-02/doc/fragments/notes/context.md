## Context
Request 1: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
Decisions: multi-tenant via business_id + composite FKs, gist exclusion for double-booking, uuid PKs, timestamptz, cents.
Added staff_services and staff_hours beyond the 5 requested tables.
Request 2: "Add payments. We take deposits and can refund." Added services.deposit_cents, appointments.deposit_cents (snapshot),
payments ledger (kind deposit/charge/refund, refund_of self-FK, positive amounts), refund-limit trigger, appointment_balances view.
Assumed: single provider-agnostic ledger, no tax/tips/payouts. Deposit-refund policy left to app code.
Nothing tested against a live Postgres.
