## Changelog

1. Base schema: businesses, practitioners, services, customers, appointments, availability, rationale.
2. Payments: `payments` ledger for deposits and refunds, with a net-paid view.
3. Customer tags: `tags` and `customer_tags` tables. **No longer in the design.** They were dropped in a later rewrite and nothing in the schema refers to them now.
4. Multi-tenancy: `business_id` and composite foreign keys on every table except `businesses`.
5. Recurring appointments: `appointment_series` and `materialize_series()`.
6. Soft delete and audit: `deleted_at` columns and an `audit_log` table.
7. Indexes: query-to-index mapping plus four new indexes.
