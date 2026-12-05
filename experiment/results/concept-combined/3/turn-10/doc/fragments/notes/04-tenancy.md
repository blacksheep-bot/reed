# Tenancy assumptions
- Request: "Make it multi-tenant. Every table needs to be scoped to a business."
- Found the schema already had business_id nearly everywhere; the fixes were the gaps (appointments lacked UNIQUE (business_id, id); several tables didn't show FK → businesses; indexes/PK not tenant-leading) plus adding RLS as real enforcement.
- Assumed: shared database, shared schema, one business_id per request set via `set_config('app.business_id', ..., true)`; `businesses` itself is the tenant root and has no business_id.
- Assumed: provider ids (payments/refunds) stay globally unique because webhooks have no tenant context.
- Not decided: practitioner login/auth across businesses (one person working at two businesses), a separate admin/migration role, per-tenant data export/deletion, schema-per-tenant alternative.
- Not run against a real Postgres; SQL is unverified. `ON DELETE SET NULL (col)` needs PG15+.
