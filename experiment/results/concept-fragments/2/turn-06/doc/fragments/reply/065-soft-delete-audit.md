## Soft deletes and audit log

Every table has a nullable `deleted_at timestamptz`. A row is live when it is `NULL`. Delete with `UPDATE ... SET deleted_at = now()`, never `DELETE`.

- **Uniqueness only among live rows.** Business slug, practitioner email, customer email and tag name are partial unique indexes (`WHERE deleted_at IS NULL`), so a deleted customer's email can be reused.
- **Join tables** (`practitioner_services`, `customer_tags`) keep their primary keys, so re-adding a pairing clears `deleted_at` instead of inserting.
- **Double-booking constraint** ignores soft-deleted appointments.
- **Reads must filter.** Every query needs `deleted_at IS NULL`. To make that automatic, add `deleted_at IS NULL` to the RLS `USING` clause or create `*_live` views. The sample queries above already filter.
- **Cascades don't fire on soft delete.** Soft-deleting a customer leaves their appointments live. Decide in application code whether to cascade, or add a trigger.
- **Hard delete** is still needed for privacy erasure requests. Do it from a privileged role; the audit log keeps only the ids and diffs, so scrub personal data there too.

```sql
CREATE TABLE audit_log (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at  timestamptz NOT NULL DEFAULT now(),
    business_id  uuid,                                  -- null only for businesses without a tenant context
    table_name   text        NOT NULL,
    row_id       uuid,                                  -- null for join tables with composite keys
    action       text        NOT NULL CHECK (action IN ('insert','update','delete','soft_delete','restore')),
    actor_id     uuid,                                  -- practitioner or system user; null = system/webhook
    old_data     jsonb,
    new_data     jsonb,
    txid         bigint      NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;
  IF act = 'update' AND (o - 'updated_at') = (n - 'updated_at') THEN
    RETURN NULL;                                        -- no real change
  END IF;
  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME, (r->>'id')::uuid, act,
    nullif(current_setting('app.user_id', true), '')::uuid,
    o, n);
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'businesses','practitioners','practitioner_working_hours','services','practitioner_services',
    'customers','tags','customer_tags','appointments','payments','refunds'
  ] LOOP
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_trigger()', t);
  END LOOP;
END $$;

-- Append-only, tenant-scoped, readable but not editable by the app role
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id', true)::uuid);
REVOKE ALL ON audit_log FROM app_role;                  -- your non-superuser app role
GRANT SELECT ON audit_log TO app_role;
```

The app sets the actor once per transaction, next to the tenant: `SELECT set_config('app.user_id', '<practitioner uuid>', true);`. The trigger is `SECURITY DEFINER` so it can insert even though the app role has no write access to `audit_log`. Run the `CREATE FUNCTION` as a role that can write the table.

What the log records: every insert, update and hard delete, with full before and after rows as JSON. Updates that change nothing but `updated_at` are skipped. Soft deletes and restores get their own `action` values, so "who deleted this and when" is a single query:

```sql
SELECT occurred_at, actor_id, old_data, new_data
FROM audit_log
WHERE business_id = $1 AND table_name = 'customers' AND row_id = $2
ORDER BY occurred_at;
```
