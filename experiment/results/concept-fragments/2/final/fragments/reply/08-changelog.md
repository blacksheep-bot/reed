## Changelog

1. **Base schema.** Businesses, practitioners, services, customers and appointments, with a double-booking exclusion constraint.
2. **Payments.** `payments` and `refunds` ledger tables and `services.deposit_cents`.
3. **Customer tags (dropped).** Added `tags` and `customer_tags`. You removed them in request 6, so they are not in the design.
4. **Multi-tenant pass.** `business_id` and composite FKs on every tenant table, plus row-level security.
5. **Soft deletes and audit log.** `deleted_at` on all tables, partial unique indexes, and a trigger-based `audit_log`.
6. **Tags removed.** `tags` and `customer_tags` dropped everywhere.
7. **Recurring appointments.** `appointment_series` and `appointments.series_id` with `occurrence_date`.
8. **Indexes.** Query-pattern table and new partial indexes.
