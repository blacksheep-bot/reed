## Changelog

1. Initial schema: businesses, staff, services, customers, appointments, with a double-booking exclusion constraint.
2. Payments: `payments` ledger for deposits and refunds, plus `deposit_cents` on services and appointments.
3. Customer tags: added, then removed in step 7. Tags are not part of the design.
4. Multi-tenant: `business_id` on every table, composite FKs, row-level security.
5. Renamed staff to practitioners everywhere.
6. Soft deletes on every table, plus an `audit_log`.
7. Dropped the tagging system (see step 3).
8. Recurring appointments: `appointment_series` plus materialized occurrences.
9. Indexes section mapping query patterns to indexes.
