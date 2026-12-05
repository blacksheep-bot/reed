Assumptions in the bookings schema reply:
- Multi-tenant, one appointment = one staff + one service + one customer.
- Customers are scoped per business; no global identity.
- Left out on purpose: time off, group or multi-service bookings, reminders, auth.
- Payments added on request ("deposits and refunds"): single `payments` ledger, deposit amount per service, Stripe-like processor assumed. Not modelled: payouts, fees, disputes, tips, tax, stored cards.
- No user constraints given beyond "businesses, staff, services, customers, appointments".
