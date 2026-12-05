# Assumptions
- Multi-tenant, single location per business, customers scoped per business.
- Overlap prevention via btree_gist exclusion constraint on staff_id + tstzrange.
- SQL not executed against a live Postgres; written from knowledge.
