# Notes
- Task: Postgres schema for bookings app (businesses, staff, services, customers, appointments) with columns/types + short rationale.
- Delivered in reply.md. Added extras: staff_working_hours, staff_services (join).
- Payments request: "we take deposits and can refund". Added services.deposit_cents, appointments.deposit_cents, payments, refunds tables + enums.
- Assumptions: multi-tenant by business_id; customers scoped per business; cents for money; provider assumed Stripe-like with webhooks (provider not confirmed); deposits only (no full-payment/tips/payouts); no external sources used.
- Possible follow-ups: ask which provider, forfeit-deposit/cancellation policy (refund window), time off table, RLS policies, recurring appointments, full runnable DDL.
