# Design assumptions
- Multi-tenant (business_id everywhere), Postgres 13+ (gen_random_uuid built in), needs btree_gist and citext.
- Buffers between appointments, payments, recurrence, and user logins deliberately left out; offer if asked.
- Weekday convention: 0 = Sunday.
