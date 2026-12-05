## Changelog

- Base schema: businesses, staff, services, customers, appointments, with a no-double-booking constraint.
- Payments: deposits and refunds as a ledger.
- Customer tagging was added, then **removed again**. It is not part of the design.
- Multi-tenant: every table scoped to a business with composite foreign keys.
- Renamed `staff` to `practitioners` everywhere.
- Soft deletes on every table, plus an append-only audit log.
- Recurring appointments (series plus generated occurrences).
- Indexes section covering the main query patterns.
