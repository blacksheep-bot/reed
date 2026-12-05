## Row-level security

The composite FKs stop cross-tenant links. RLS stops cross-tenant reads and writes. The application sets the tenant once per transaction, and every policy compares `business_id` to it.

```sql
-- Per request / transaction, after authenticating the user:
--   SELECT set_config('app.business_id', '<uuid>', true);   -- true = transaction-local

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'practitioners','practitioner_working_hours','services','practitioner_services','customers',
    'tags','customer_tags','appointments','payments','refunds'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING      (business_id = current_setting(''app.business_id'', true)::uuid)
         WITH CHECK (business_id = current_setting(''app.business_id'', true)::uuid)', t);
  END LOOP;
END $$;

-- businesses is the tenant row itself, so it is scoped by id
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON businesses
  USING (id = current_setting('app.business_id', true)::uuid);
```

- The audit log has its own read-only policy in the soft delete section, so it is not in this loop.
- If `app.business_id` is unset, `current_setting(..., true)` returns null, the comparison is null, and no rows are visible. It fails closed.
- The app must connect as a role that is not a superuser and does not have `BYPASSRLS`. Superusers and roles with `BYPASSRLS` skip every policy. `FORCE` also applies the policies to the table owner.
- Pre-tenant paths need a separate privileged role or a `SECURITY DEFINER` function. Examples are looking up a business by `slug` on a public booking page, or resolving a payment webhook by `provider_ref`.
