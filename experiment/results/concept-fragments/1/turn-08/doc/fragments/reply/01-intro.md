# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for practitioners, services, customers and appointments. Requires Postgres 13+ with the `citext` and `btree_gist` extensions.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```
