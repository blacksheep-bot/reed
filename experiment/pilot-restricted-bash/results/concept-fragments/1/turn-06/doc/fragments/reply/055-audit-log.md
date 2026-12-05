## Soft deletes and audit log

Soft delete is `UPDATE ... SET deleted_at = now()`, and restore sets it back to `NULL`. Hard `DELETE` is blocked on every table unless a purge job sets `app.allow_hard_delete = 'on'` for its transaction. The app sets `app.actor_id` (a user or practitioner uuid) per transaction so the log knows who did it.

```sql
CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   uuid,                 -- no FK: the log must outlive purged tenants
  table_name    text NOT NULL,
  row_id        uuid NOT NULL,
  action        text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id      uuid,                 -- from app.actor_id
  changed_at    timestamptz NOT NULL DEFAULT now(),
  old_data      jsonb,
  new_data      jsonb,
  changed_cols  text[]
);
CREATE INDEX audit_log_row_idx      ON audit_log (table_name, row_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, changed_at DESC);

-- audit_log is append-only
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  act text;
  cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF o = n THEN RETURN NEW; END IF;                       -- no-op update
    act := CASE WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
                ELSE 'update' END;
    SELECT array_agg(key) INTO cols FROM jsonb_each(n) WHERE o->key IS DISTINCT FROM value;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data, changed_cols)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (COALESCE(n, o)->>'id')::uuid
         ELSE (COALESCE(n, o)->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (COALESCE(n, o)->>'id')::uuid,
    act,
    NULLIF(current_setting('app.actor_id', true), '')::uuid,
    o, n, cols
  );
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;

CREATE FUNCTION block_hard_delete() RETURNS trigger AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;

-- attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioner_working_hours','services',
    'practitioner_services','customers','tags','customer_tags','appointments','payments'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION block_hard_delete()',
                   t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()',
                   t || '_audit', t);
  END LOOP;
END $$;
```

Usage:

```sql
BEGIN;
SELECT set_config('app.actor_id', '<user uuid>', true);       -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE id = $1 AND business_id = $2;
COMMIT;

-- history of one row
SELECT changed_at, action, actor_id, changed_cols FROM audit_log
WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```
