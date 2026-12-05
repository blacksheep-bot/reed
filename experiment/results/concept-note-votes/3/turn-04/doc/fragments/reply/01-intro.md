# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a business. `businesses` is the tenant root, and all other tables carry `business_id NOT NULL` with row-level security enforcing it. Tables: `businesses`, `staff`, `services`, `staff_services`, `staff_working_hours`, `customers`, `appointments`, plus `payments`, `refunds`, `tags`, `customer_tags`.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```
