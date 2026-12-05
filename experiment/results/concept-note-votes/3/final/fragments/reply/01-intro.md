# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a business. `businesses` is the tenant root, and all other tables carry `business_id NOT NULL` with row-level security enforcing it. Tables: `businesses`, `practitioners`, `services`, `practitioners_services`, `practitioners_working_hours`, `customers`, `appointments`, `appointment_series` (recurring bookings), plus `payments`, `refunds`, and an append-only `audit_log`. Every table also has a `deleted_at` column for soft deletes (see the soft deletes section).

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```
