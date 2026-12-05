## Soft deletes and audit log

Every table above has a nullable `deleted_at`: `NULL` means live, a timestamp means deleted. Deleting is `UPDATE ... SET deleted_at = now()`, restoring is setting it back to `NULL`. Uniqueness that should only apply to live rows (slug, emails, tag names) uses partial unique indexes, so a deleted name can be reused. The double-booking constraint ignores deleted appointments. Keys that must never be reused (`idempotency_key`, `provider_ref`) stay fully unique.

```sql
CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  business_id  uuid,                     -- no FK: the log must outlive the business
  table_name   text NOT NULL,
  row_id       text,                     -- id, or "a:b" for join tables
  action       text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','delete')),
  actor_id     uuid,                     -- who did it (see below)
  old_data     jsonb,
  new_data     jsonb,
  changed      text[],                   -- column names that changed (updates)
  txid         bigint NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);
CREATE INDEX ON audit_log (table_name, row_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text; chg text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO chg FROM jsonb_each(n)
      WHERE key <> 'updated_at' AND o->key IS DISTINCT FROM n->key;
    IF chg IS NULL THEN RETURN NULL; END IF;          -- nothing meaningful changed
    act := CASE
      WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
      WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
      ELSE 'update' END;
  ELSE
    act := lower(TG_OP);
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data, changed)
  VALUES (
    COALESCE((r->>'business_id')::uuid, CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    COALESCE(r->>'id', concat_ws(':', r->>'customer_id', r->>'tag_id', r->>'practitioner_id', r->>'service_id')),
    act,
    nullif(current_setting('app.actor_id', true), '')::uuid,
    o, n, chg
  );
  RETURN NULL;
END $$;

-- attach to every table
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','practitioners_working_hours','services',
    'practitioners_services','customers','appointments','tags','customer_tags','payments']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
  END LOOP;
END $$;

-- append-only: block edits and deletes of the log itself
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
```

How it works:

- **Who did it:** at the start of each request's transaction, run `SELECT set_config('app.actor_id', '<practitioner uuid>', true);`. It is transaction-local, so pooled connections don't leak it. If unset, `actor_id` is `NULL` (system or migration).
- **History of a row:** `SELECT * FROM audit_log WHERE table_name = 'customers' AND row_id = '<id>' ORDER BY id;`. One business's activity: filter on `business_id` and `occurred_at`.
- **Reading live data:** add `deleted_at IS NULL`, or wrap each table in a `*_live` view if you want that hidden from queries.
- **Soft delete does not cascade.** Deleting a practitioner or customer leaves their appointments and tags live, so delete or cancel those in the same transaction. Hard `DELETE` (and `ON DELETE CASCADE`) still work, are logged as `delete`, and should be reserved for purges.
