## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, with a rationale.
2. Payments: deposits and refunds.
3. Customer tagging (`customer_tags`, `customer_tag_assignments`). **Removed in request 7.**
4. Multi-tenant: `business_id` on every table, composite FKs and row-level security.
5. Renamed staff to practitioners.
6. Soft deletes on every table, plus a trigger-based audit log.
7. Dropped the tagging system.
8. Recurring appointments (`appointment_series`).
9. Indexes section.
