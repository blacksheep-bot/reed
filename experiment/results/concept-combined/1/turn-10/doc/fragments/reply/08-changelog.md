## changelog

1. Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments, plus a rationale.
2. Payments: deposits and refunds via a `payments` ledger.
3. Customer tagging (`tags`, `customer_tags`). **Dropped in a later request and not in the design now.**
4. Multi-tenancy: every table scoped to a business (fixed `practitioner_hours` and `appointment_balances`).
5. Rename `staff` to `practitioners` everywhere.
6. Soft deletes on every table, plus an audit log.
7. Tagging removed entirely ("we're not doing that").
8. Recurring appointments (`appointment_series`, materialized occurrences).
9. Indexes and query patterns section.
