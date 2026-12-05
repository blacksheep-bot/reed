# Bookings app: Postgres schema

Multi-tenant (one row in `businesses` per tenant). All keys are `uuid`, all timestamps are `timestamptz`. Every table other than `businesses` itself (practitioners, practitioner_working_hours, services, practitioner_services, customers, tags, customer_tags, appointments, payments) carries a non-null `business_id`, and every cross-table reference is a composite `(business_id, id)` foreign key, so tenant isolation is enforced by constraints. Every table except `audit_log` also has a nullable `deleted_at` (soft delete; `NULL` = live), and every change is recorded in `audit_log`. Uniqueness rules that should only apply to live rows are partial unique indexes (`WHERE deleted_at IS NULL`).

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- for the no-double-booking constraint
```
