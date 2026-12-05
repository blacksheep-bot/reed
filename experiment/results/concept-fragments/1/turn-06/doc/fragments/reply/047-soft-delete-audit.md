## Soft deletes and audit log

Every table has a nullable `deleted_at`. To delete, set it; to restore, clear it. Unique rules that users can collide with (business slug, customer email, tag name) are partial indexes over live rows, so a deleted value can be reused. The booking overlap constraint also ignores deleted appointments.

```sql
-- Delete / restore
UPDATE customers SET deleted_at = now()  WHERE business_id = $1 AND id = $2;
UPDATE customers SET deleted_at = NULL   WHERE business_id = $1 AND id = $2;

-- Append-only change history
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  uuid,                             -- no FK on purpose: history survives a purge
  table_name   text NOT NULL,
  row_id       text,                             -- NULL for join tables without an id column
  action       text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id     uuid,                             -- from the app.actor_id setting, NULL for system/manual changes
  changed_cols text[],
  old_data     jsonb,
  new_data     jsonb,
  txid         bigint NOT NULL DEFAULT txid_current()
);

CREATE INDEX audit_log_row_idx      ON audit_log (table_name, row_id, occurred_at);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, occurred_at);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act  text;
  cols text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key ORDER BY key) INTO cols
    FROM jsonb_each(n) WHERE key <> 'updated_at' AND o -> key IS DISTINCT FROM value;
    IF cols IS NULL THEN RETURN NEW; END IF;     -- nothing but updated_at changed
    act := CASE WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
                ELSE 'update' END;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, changed_cols, old_data, new_data)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME, r->>'id', act,
    nullif(current_setting('app.actor_id', true), '')::uuid,
    cols, o, n);
  RETURN COALESCE(NEW, OLD);
END $$;

-- Attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','customers',
    'practitioner_services','practitioner_working_hours','tags','customer_tags',
    'appointments','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- Make the log tamper-resistant
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;

CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
```

Set the actor once per transaction: `SELECT set_config('app.actor_id', $1, true);`.

Things to know:

1. **Reads must filter `deleted_at IS NULL`.** Easiest is a `*_live` view per table, or a default scope in your ORM.
2. **Deleting a parent does not cascade.** Soft-deleting a customer leaves their appointments, tags and payments untouched, which is usually what you want. Soft-deleting a business or practitioner needs app code to decide what happens to the rest.
3. **Payments:** `deleted_at` only hides a row. The refund trigger and `appointment_balances` still count it, because hiding a record doesn't undo money that moved. Correct mistakes with a refund row.
4. **Re-adding a removed link** (`practitioner_services`, `customer_tags`): clear `deleted_at` on the existing row, or use `INSERT ... ON CONFLICT DO UPDATE SET deleted_at = NULL`, since their primary key still covers deleted rows.
5. **Hard deletes still work** (and are logged as `delete`), for example a GDPR purge. The audit row keeps the old data, so erase personal data there too if you must.
6. **Table owners and superusers can drop the triggers.** For real tamper resistance, also revoke `UPDATE`/`DELETE`/`TRUNCATE` on `audit_log` from the app role.
