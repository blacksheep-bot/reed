# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, staff, services, customers and appointments. Two small join tables (`staff_services`, `staff_hours`) are added because appointments need them to be useful, and a `payments` ledger covers deposits and refunds.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```
