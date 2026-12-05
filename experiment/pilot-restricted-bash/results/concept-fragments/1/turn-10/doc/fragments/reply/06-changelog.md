## Changelog

1. Initial schema: businesses, practitioners, services, customers, appointments, with a short rationale.
2. Renamed staff to practitioners everywhere (tables, columns, indexes, prose).
3. Added payments (deposits and refunds). **Still in the design.**
4. Added customer tagging. **Removed again at request 7; not in the design.**
5. Made it multi-tenant, with every table scoped by `business_id`.
6. Added soft deletes to every table plus a trigger-based audit log.
7. Dropped the tagging system.
8. Added recurring appointments.
9. Added an indexes section.
