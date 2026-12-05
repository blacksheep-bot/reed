Assumptions in the bookings schema reply:
- Multi-tenant, one appointment = one staff + one service + one customer.
- Customers are scoped per business; no global identity.
- Left out on purpose: time off, group or multi-service bookings, payments, reminders, auth.
- No user constraints given beyond "businesses, staff, services, customers, appointments".
