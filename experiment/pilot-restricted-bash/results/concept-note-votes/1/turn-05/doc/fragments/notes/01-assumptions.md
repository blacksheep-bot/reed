Assumptions in the bookings schema reply:
- Multi-tenant, one appointment = one practitioner + one service + one customer.
- Customers are scoped per business; no global identity.
- Left out on purpose: time off, group or multi-service bookings, reminders, auth.
- Payments added on request ("deposits and refunds"): single `payments` ledger, deposit amount per service, Stripe-like processor assumed. Not modelled: payouts, fees, disputes, tips, tax, stored cards.
- Customer tags added on request: per-business `tags` + `customer_tags` join table. Not modelled: tag categories/hierarchy, automatic tagging rules, tags on other entities.
- Multi-tenancy pass: only `practitioner_working_hours` and `practitioner_services` lacked `business_id`; added both. Composite FKs everywhere; RLS suggested, not mandated. `businesses` is the tenant root so has no business_id.
- No user constraints given beyond "businesses, practitioners, services, customers, appointments".
