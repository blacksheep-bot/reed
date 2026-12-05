# Bookings app: Postgres schema

Multi-tenant schema: every table is scoped to a `business` via `business_id`, and composite foreign keys keep references inside one business. Staff perform services, customers book appointments with a staff member for a service. Requires `btree_gist` (for the double-booking constraint) and `citext` (for case-insensitive emails and slugs).

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;
```
