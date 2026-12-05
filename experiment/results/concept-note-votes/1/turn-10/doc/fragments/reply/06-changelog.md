## Changelog

1. Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments.
2. Payments: deposits and refunds in a single `payments` ledger.
3. Customer tagging (`tags`, `customer_tags`). **Dropped in change 7; no longer in the design.**
4. Multi-tenant: `business_id` on every table except `businesses`, with composite foreign keys.
5. Renamed staff to practitioners everywhere.
6. Soft deletes on all tables, plus a trigger-based `audit_log`.
7. Removed the tagging system.
8. Recurring appointments: `appointment_series` rule table plus materialised appointments.
9. Indexes section covering the main query patterns.
