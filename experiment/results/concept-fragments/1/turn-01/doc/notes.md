# Assumptions
- Multi-tenant, one business per tenant; customers scoped per business.
- Postgres 13+ with citext and btree_gist; UUID PKs (gen_random_uuid built in since PG13).
- Weekday 0 = Sunday. Not tested against a live database; SQL written by hand.
