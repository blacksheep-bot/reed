Assumptions in the bookings schema reply:
- Multi-tenant, one appointment = one practitioner + one service + one customer.
- Customers are scoped per business; no global identity.
- Left out on purpose: time off, group or multi-service bookings, reminders, auth.
- Payments added on request ("deposits and refunds"): single `payments` ledger, deposit amount per service, Stripe-like processor assumed. Not modelled: payouts, fees, disputes, tips, tax, stored cards.
- Customer tags were added, then dropped on request ("we're not doing that"): no `tags`/`customer_tags` tables anywhere.
- Multi-tenancy pass: only `practitioner_working_hours` and `practitioner_services` lacked `business_id`; added both. Composite FKs everywhere; RLS suggested, not mandated. `businesses` is the tenant root so has no business_id.
- Soft deletes + audit log added on request ("soft deletes to everything, and an audit log"): `deleted_at` on all 8 tables, partial uniques, manual cascade, succeeded payments can't be soft-deleted (my call). Audit log is one trigger-filled append-only table with jsonb old/new data, actor via `set_config('app.*')`. Open: PII in audit rows vs erasure, 90-day purge is a placeholder.
- Recurring appointments added on request: `appointment_series` (RRULE text + local start_time) plus materialised appointments with `series_id`/`occurrence_date`. 12-week horizon is a placeholder. Conflicting dates are skipped and reported. Deposit per occurrence is my default. Soft deletes now cover 9 tables (added `appointment_series`).
- No user constraints given beyond "businesses, practitioners, services, customers, appointments".
