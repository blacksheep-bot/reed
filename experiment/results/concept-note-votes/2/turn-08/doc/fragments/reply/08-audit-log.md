## Audit log

One append-only table records every insert, update, soft delete, restore and hard delete on every table, written by a trigger so no code path can skip it.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | tenant of the changed row; null only for changes to `businesses` made outside a tenant (use the row's own id otherwise) |
| table_name | text | not null |
| row_id | bigint | PK of the changed row, null for join tables without a surrogate id |
| action | text | check in (`insert`,`update`,`soft_delete`,`restore`,`delete`) |
| old_data | jsonb | null on insert |
| new_data | jsonb | null on delete |
| changed_fields | text[] | column names that differ, for updates |
| actor_id | bigint | practitioner id from `app.actor_id`, null for system jobs |
| actor_ip / request_id | inet / text | optional, from `app.request_id` |
| txid | bigint | `txid_current()`, groups changes made in one transaction |
| occurred_at | timestamptz | default `clock_timestamp()` |

```sql
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    bigint,
  table_name     text   NOT NULL,
  row_id         bigint,
  action         text   NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data       jsonb,
  new_data       jsonb,
  changed_fields text[],
  actor_id       bigint,
  request_id     text,
  txid           bigint NOT NULL DEFAULT txid_current(),
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON audit_log (business_id, table_name, row_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, actor_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;

  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;  -- no-op update

  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data, changed_fields, actor_id, request_id)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::bigint ELSE (r->>'business_id')::bigint END,
    TG_TABLE_NAME,
    (r->>'id')::bigint,
    act, o, n,
    CASE WHEN TG_OP = 'UPDATE' THEN
      ARRAY(SELECT key FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM n->key) END,
    NULLIF(current_setting('app.actor_id', true), '')::bigint,
    NULLIF(current_setting('app.request_id', true), '')
  );
  RETURN NULL;
END $$;

-- attach to every table (AFTER, so it sees the final row, including the soft-delete conversion)
CREATE TRIGGER customers_audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row();
```

Protect the log:

```sql
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::bigint);
-- inserts come from the SECURITY DEFINER trigger, so the app role needs no INSERT policy
```

Per request, set the actor along with the tenant: `SET LOCAL app.business_id = '42'; SET LOCAL app.actor_id = '7';`.

Notes:

- Triggers fire on the soft-delete `UPDATE`, so a soft delete shows as `soft_delete` and a purge by the retention job shows as `delete`.
- Sensitive columns (for example customer `notes`) are copied into `old_data` and `new_data`. Strip or hash them in the function if the log has a wider audience than the table.
- The log grows fast. Partition by `occurred_at` (monthly) once it is large, and archive old partitions rather than deleting rows.
- Reads of data are not logged, only changes.
