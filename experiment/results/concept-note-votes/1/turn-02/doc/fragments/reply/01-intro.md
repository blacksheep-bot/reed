# Bookings app: Postgres schema

Multi-tenant: every row hangs off `businesses`. Uses `uuid` keys, `timestamptz` for instants, and an exclusion constraint to prevent double-booking.

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-overlap constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails
```
