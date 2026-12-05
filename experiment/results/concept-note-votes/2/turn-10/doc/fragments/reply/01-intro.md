# Bookings app: Postgres schema

Multi-tenant: every table carries a `business_id` (only `businesses` itself uses its own `id`), and every foreign key between tenant tables is composite so a row can never point at another business's data. See Tenant isolation below. Requires `CREATE EXTENSION btree_gist;` (for the double-booking constraint) and `citext` (for emails). Recurring bookings are modelled as a series plus materialized appointments. Every table also has `deleted_at` (soft deletes) and changes are recorded in `audit_log`; see Soft deletes and Audit log below.
