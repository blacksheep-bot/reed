## Extensions and types

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- needed for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive emails/slugs

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```
