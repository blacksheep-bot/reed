# Bookings app: Postgres schema

Multi-tenant schema: every row hangs off a `business`. Needs extensions `btree_gist` and `citext`. IDs are `uuid` (`gen_random_uuid()`), timestamps are `timestamptz`, money is integer cents.
