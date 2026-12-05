# Bookings app: Postgres schema

Multi-tenant: every row hangs off `businesses`. Requires `CREATE EXTENSION btree_gist;` (for the double-booking constraint) and `citext` (for emails).
