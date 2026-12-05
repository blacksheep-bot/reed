# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) covering businesses, practitioners, services, customers and appointments. It also includes the two supporting tables you need for real availability: `practitioner_services` and `practitioner_working_hours`. Every table except `businesses` itself carries a `NOT NULL business_id`, and every foreign key between tenant tables is composite on `(business_id, id)`, so a row can never point at another tenant's data. Row-level security (last section) makes the database enforce the scoping too.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the overlap constraint
```
