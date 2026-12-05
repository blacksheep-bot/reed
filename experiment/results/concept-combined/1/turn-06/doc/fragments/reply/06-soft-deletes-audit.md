## soft deletes and the audit log

**Soft deletes.** Every table above has a nullable `deleted_at timestamptz`. `NULL` means live; a timestamp means deleted. To delete, `UPDATE ... SET deleted_at = now()`; to restore, set it back to `NULL`. Unique rules that should only apply to live rows (`businesses.slug`, practitioner and customer emails, tag names) are partial unique indexes `WHERE deleted_at IS NULL`, so a deleted customer's email can be reused. The double-booking constraint and `appointment_balances` also ignore deleted rows.

**Audit log.** One append-only table records every insert, update, soft delete, restore and hard delete on every table, written by triggers so no code path can skip it.

```sql
CREATE TYPE audit_action AS ENUM ('insert', 'update', 'soft_delete', 'restore', 'delete');

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz  NOT NULL DEFAULT now(),
  business_id uuid,          -- deliberately no FK: history must outlive a purged business
  table_name  text         NOT NULL,
  row_id      uuid,          -- NULL for join tables (no id column); use old_data/new_data
  action      audit_action NOT NULL,
  actor       text,          -- who did it, from the app.actor setting
  old_data    jsonb,         -- full row before (NULL on insert)
  new_data    jsonb          -- full row after  (NULL on hard delete)
);

CREATE INDEX audit_log_business_time_idx ON audit_log (business_id, occurred_at DESC);
CREATE INDEX audit_log_row_idx           ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o   jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n   jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r   jsonb := COALESCE(n, o);
  act audit_action;
BEGIN
  IF    TG_OP = 'INSERT' THEN act := 'insert';
  ELSIF TG_OP = 'DELETE' THEN act := 'delete';
  ELSIF o = n THEN RETURN NULL;                                   -- no-op update, nothing to log
  ELSIF o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN act := 'soft_delete';
  ELSIF o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN act := 'restore';
  ELSE  act := 'update';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor, old_data, new_data)
  VALUES (
    COALESCE((r->>'business_id')::uuid,
             CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    (r->>'id')::uuid,
    act,
    current_setting('app.actor', true),
    o, n);
  RETURN NULL;
END $$;

-- hard deletes are blocked unless a purge job opts in for its own transaction
CREATE FUNCTION forbid_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.allow_hard_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'hard delete on % is disabled; set deleted_at instead', TG_TABLE_NAME;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses', 'practitioners', 'services', 'customers',
                           'practitioner_services', 'practitioner_hours',
                           'tags', 'customer_tags', 'appointments', 'payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION forbid_hard_delete()', t || '_no_hard_delete', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row_change()', t || '_audit', t);
  END LOOP;
END $$;

-- the log itself can't be edited, deleted from or truncated
CREATE FUNCTION audit_log_readonly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;

CREATE TRIGGER audit_log_no_change   BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW       EXECUTE FUNCTION audit_log_readonly();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_readonly();
```

Usage: set the actor once per transaction, then change data as normal.

```sql
BEGIN;
SELECT set_config('app.actor', 'user:42', true);   -- true = this transaction only
UPDATE customers SET deleted_at = now() WHERE business_id = $1 AND id = $2;   -- soft delete
-- UPDATE customers SET deleted_at = NULL ...                                  -- restore
COMMIT;

-- history of one customer
SELECT occurred_at, action, actor, old_data, new_data
FROM audit_log WHERE table_name = 'customers' AND row_id = $1 ORDER BY id;
```

Things to know:

- **Soft delete does not cascade.** `ON DELETE CASCADE` only fires on a real `DELETE`, so soft-deleting a customer leaves their appointments and tags live. The app decides what to hide or also soft-delete, and queries must filter `deleted_at IS NULL` on each table they read (a view per table is an easy way to enforce this).
- **Foreign keys still point at deleted rows.** That is intended, so history stays intact, but nothing stops a new appointment being booked for a soft-deleted customer or practitioner. Check that in app code.
- **Hard deletes are blocked.** To purge for real (for example a data-erasure request), run `SET LOCAL app.allow_hard_delete = 'on'` in the purge transaction. The purge is still audited as `delete`.
- **The audit log holds copies of personal data** (customer names, emails, phones). A real erasure request needs a plan for `audit_log` too, which the append-only trigger deliberately makes awkward. Revoke `UPDATE`, `DELETE` and `TRUNCATE` on it from the app role, since the trigger can be dropped by the table owner.
- **Writes get slower.** Each change to a row also inserts an `audit_log` row holding the full old and new row.
