## Audit log

One append-only table, filled by a single generic trigger attached to every table, so it covers changes made by the app, scripts and manual SQL alike.

```sql
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id uuid,                -- tenant of the changed row (NULL only if the row has none)
  table_name  text NOT NULL,
  record_id   text NOT NULL,       -- id, or 'customer_id:tag_id' for join tables
  action      text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  old_data    jsonb,               -- full row before (update/soft_delete/restore/delete)
  new_data    jsonb,               -- full row after  (insert/update/soft_delete/restore)
  actor       text,                -- who did it, from app.actor (see below)
  db_user     text NOT NULL DEFAULT current_user,
  txid        bigint NOT NULL DEFAULT txid_current()
);

CREATE INDEX audit_log_record_idx   ON audit_log (table_name, record_id, id);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, occurred_at DESC);

-- Generic trigger. Pass the primary-key columns as arguments when the key isn't `id`.
CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
  keys text[] := CASE WHEN TG_NARGS = 0 THEN ARRAY['id'] ELSE TG_ARGV END;
BEGIN
  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;   -- ignore no-op updates
  act := CASE
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN TG_OP = 'UPDATE' AND o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
    ELSE lower(TG_OP) END;
  INSERT INTO audit_log (business_id, table_name, record_id, action, old_data, new_data, actor)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (SELECT string_agg(r->>k, ':' ORDER BY ord) FROM unnest(keys) WITH ORDINALITY AS u(k, ord)),
    act, o, n,
    NULLIF(current_setting('app.actor', true), '')
  );
  RETURN NULL;   -- AFTER trigger: return value ignored
END $$;

-- Attach to every table
CREATE TRIGGER businesses_audit                  AFTER INSERT OR UPDATE OR DELETE ON businesses                  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioners_audit               AFTER INSERT OR UPDATE OR DELETE ON practitioners               FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER services_audit                    AFTER INSERT OR UPDATE OR DELETE ON services                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER customers_audit                   AFTER INSERT OR UPDATE OR DELETE ON customers                   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_working_hours_audit  AFTER INSERT OR UPDATE OR DELETE ON practitioner_working_hours  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_time_off_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_time_off       FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER appointments_audit                AFTER INSERT OR UPDATE OR DELETE ON appointments                FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER payments_audit                    AFTER INSERT OR UPDATE OR DELETE ON payments                    FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER tags_audit                        AFTER INSERT OR UPDATE OR DELETE ON tags                        FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER practitioner_services_audit       AFTER INSERT OR UPDATE OR DELETE ON practitioner_services       FOR EACH ROW EXECUTE FUNCTION audit_row('practitioner_id', 'service_id');
CREATE TRIGGER customer_tags_audit               AFTER INSERT OR UPDATE OR DELETE ON customer_tags               FOR EACH ROW EXECUTE FUNCTION audit_row('customer_id', 'tag_id');

-- The log itself can't be edited or deleted, even by the app's database user
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

Set the actor once per transaction, then read the history:

```sql
-- at the start of each request's transaction (is_local = true)
SELECT set_config('app.actor', 'practitioner:6f1c…', true);

-- history of one appointment
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log
WHERE table_name = 'appointments' AND record_id = $1
ORDER BY id;

-- everything deleted in a business in the last day
SELECT * FROM audit_log
WHERE business_id = $1 AND action IN ('soft_delete', 'delete') AND occurred_at > now() - interval '1 day';
```
