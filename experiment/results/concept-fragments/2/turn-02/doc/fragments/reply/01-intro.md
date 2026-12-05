# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) covering businesses, staff, services, customers and appointments. It also includes the two supporting tables you need for real availability: `staff_services` and `staff_working_hours`. Every tenant-owned table carries `business_id`.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap constraint
```
