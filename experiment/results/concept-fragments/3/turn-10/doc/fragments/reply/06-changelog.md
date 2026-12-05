## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, plus rationale.
2. Added payments: deposits and refunds as an append-only ledger.
3. Added customer tagging. **Removed in step 7**, so it is not in the design.
4. Made the schema multi-tenant: `business_id` on every table, with composite FKs.
5. Renamed `staff` to `practitioners` everywhere.
6. Added soft deletes (`deleted_at`) and a trigger-based audit log.
7. Dropped the tagging system (you decided not to build it).
8. Added recurring appointments (series rules plus materialized occurrences).
9. Added the indexes section for the main query patterns.
