# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every child table carries `business_id` so tenant isolation is enforceable by constraint.

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```
