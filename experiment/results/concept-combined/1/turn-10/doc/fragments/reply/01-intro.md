# Bookings app: Postgres schema

Multi-tenant schema (one row in `businesses` per tenant) for businesses, practitioners, services, customers and appointments. Two small join tables (`practitioner_services`, `practitioner_hours`) are added because appointments need them to be useful, a `payments` ledger covers deposits and refunds, and `appointment_series` supports recurring appointments. Every table supports soft deletes (`deleted_at`), and an `audit_log` records every change.

## Setup

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
CREATE EXTENSION IF NOT EXISTS citext;      -- case-insensitive email/slug

CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```
