# Bookings app: Postgres schema

Multi-tenant: `businesses` is the tenant root, and every other table carries a `business_id NOT NULL`. Every foreign key between tenant tables is composite `(business_id, id)`, so a row can never reference another business's data. Uses `uuid` keys, `timestamptz` for instants, and an exclusion constraint to prevent double-booking.

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails
```
