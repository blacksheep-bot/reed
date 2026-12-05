## Audit log

One append-only table, filled by a trigger on every table above. Run it after all the `CREATE TABLE` statements.

```sql
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  business_id    uuid,                          -- no FK: log outlives hard-deleted businesses
  table_name     text NOT NULL,
  row_id         text NOT NULL,                 -- PK value; composite keys joined with ':'
  action         text NOT NULL CHECK (action IN ('insert', 'update', 'soft_delete', 'restore', 'delete')),
  actor_id       text,                          -- from SET LOCAL app.actor_id
  txid           bigint NOT NULL DEFAULT txid_current(),
  changed_fields text[],                        -- updates only
  old_data       jsonb,
  new_data       jsonb
);

CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);   -- history of one row

-- Generic trigger. Optional args name the PK columns (default: 'id').
CREATE FUNCTION audit_row_change() RETURNS trigger AS $$
DECLARE
  old_j   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  new_j   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  rec     jsonb := COALESCE(new_j, old_j);
  act     text;
  changed text[];
  pk_cols text[] := CASE WHEN TG_NARGS = 0 THEN ARRAY['id'] ELSE TG_ARGV END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN
    act := 'delete';                            -- hard delete (e.g. cascade from a business)
  ELSE
    SELECT array_agg(n.key ORDER BY n.key) INTO changed
      FROM jsonb_each(new_j) AS n(key, value)
      WHERE n.value IS DISTINCT FROM (old_j -> n.key);
    IF changed IS NULL THEN RETURN NULL; END IF;   -- no-op update, nothing to log
    act := CASE
      WHEN old_j->>'deleted_at' IS NULL     AND new_j->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN old_j->>'deleted_at' IS NOT NULL AND new_j->>'deleted_at' IS NULL     THEN 'restore'
      ELSE 'update' END;
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id,
                         changed_fields, old_data, new_data)
  VALUES (
    (CASE WHEN TG_TABLE_NAME = 'businesses' THEN rec->>'id' ELSE rec->>'business_id' END)::uuid,
    TG_TABLE_NAME,
    (SELECT string_agg(rec->>c, ':' ORDER BY ord) FROM unnest(pk_cols) WITH ORDINALITY AS u(c, ord)),
    act,
    NULLIF(current_setting('app.actor_id', true), ''),
    changed, old_j, new_j
  );
  RETURN NULL;
END $$ LANGUAGE plpgsql;

-- Attach to every table with a single-column "id" key
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses', 'practitioners', 'services', 'customers', 'tags',
                           'practitioner_working_hours', 'appointments', 'payments', 'refunds']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- Join tables have composite keys
CREATE TRIGGER practitioner_services_audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('practitioner_id', 'service_id');
CREATE TRIGGER customer_tags_audit AFTER INSERT OR UPDATE OR DELETE ON customer_tags
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('customer_id', 'tag_id');

-- The log itself can't be edited or removed
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```
