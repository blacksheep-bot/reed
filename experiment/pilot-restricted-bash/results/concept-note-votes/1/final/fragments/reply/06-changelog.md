## changelog

1. Initial schema: businesses, practitioners (first called staff), services, customers, appointments.
2. Payments: `payments` ledger for deposits and refunds, `deposit_cents` on services.
3. Customer tagging: added, then **removed** at request 7. No `tags` or `customer_tags` tables remain.
4. Multi-tenancy: `business_id` on every table, composite FKs.
5. Rename: staff to practitioners everywhere.
6. Soft deletes and audit log.
7. Tagging dropped (see 3).
8. Recurring appointments: `appointment_series`.
9. Indexes section.
