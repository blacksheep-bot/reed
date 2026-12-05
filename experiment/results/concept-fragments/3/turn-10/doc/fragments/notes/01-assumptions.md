# Assumptions
- Multi-tenant, single location per business, customers scoped per business.
- Overlap prevention via btree_gist exclusion constraint on practitioner_id + tstzrange.
- SQL not executed against a live Postgres; written from knowledge.
- Tenancy audit: every table has business_id; refund->deposit FK and practitioners_working_hours made composite; view exposes business_id. `businesses` itself is the tenant root. No RLS policies written (could add).
