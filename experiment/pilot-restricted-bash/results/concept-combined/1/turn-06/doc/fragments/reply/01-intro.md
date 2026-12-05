# Bookings app: Postgres schema

Multi-tenant: every row belongs to a business. Every table is soft-deleted (`deleted_at timestamptz`, NULL = live) and every change is recorded in an audit log. Requires `CREATE EXTENSION IF NOT EXISTS btree_gist; CREATE EXTENSION IF NOT EXISTS citext;`

To soft-delete, run `UPDATE <table> SET deleted_at = now() WHERE ...` instead of `DELETE`. To restore, set it back to NULL. Queries must filter `deleted_at IS NULL`. Before writing, the app should run `SET LOCAL app.actor_id = '<user id>'` in the transaction, so the audit log knows who acted.

```sql
CREATE TYPE appointment_status AS ENUM
  ('pending', 'confirmed', 'completed', 'cancelled', 'no_show');
```
