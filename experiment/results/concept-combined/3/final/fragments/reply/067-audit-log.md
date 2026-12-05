## Audit log

One append-only table records every change to every other table. Triggers write it, so it works even when a change comes from a script or a console session instead of the app.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint | PK, `GENERATED ALWAYS AS IDENTITY`, gives a total order |
| business_id | uuid | FK → businesses, NOT NULL; for `businesses` rows it is the row's own `id` |
| table_name | text | NOT NULL |
| row_pk | jsonb | NOT NULL, the primary key, e.g. `{"id": "..."}` or `{"business_id": "...", "practitioner_id": "...", "service_id": "..."}` for join tables |
| action | text | NOT NULL, CHECK in (`insert`,`update`,`soft_delete`,`restore`,`hard_delete`) |
| old_data | jsonb | whole row before the change, NULL on insert |
| new_data | jsonb | whole row after the change, NULL on hard delete |
| changed_columns | text[] | on update, soft delete and restore: the columns that changed, ignoring `updated_at` |
| actor_id | uuid | who did it (a practitioner id), NULL for system jobs |
| actor_type | text | e.g. `practitioner`, `customer`, `system`, `webhook` |
| request_id | text | ties together all rows written by one request |
| occurred_at | timestamptz | NOT NULL, default `now()` (transaction start) |

Indexes: `(business_id, table_name, row_pk, id)` for "history of this row", `(business_id, occurred_at DESC)` for the activity feed, and `(business_id, actor_id, occurred_at DESC)`.

**Trigger.** One generic function, attached to each table with the primary key columns as arguments:

```sql
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := coalesce(n, o);
  changed text[];
  act text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO changed FROM jsonb_each(n)
     WHERE key <> 'updated_at' AND o -> key IS DISTINCT FROM n -> key;
    IF changed IS NULL THEN RETURN NULL; END IF;     -- nothing but updated_at changed
    act := CASE WHEN o->>'deleted_at' IS NULL     AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
                WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL     THEN 'restore'
                ELSE 'update' END;
  ELSIF TG_OP = 'DELETE' THEN act := 'hard_delete';
  ELSE act := 'insert';
  END IF;

  INSERT INTO audit_log (business_id, table_name, row_pk, action, old_data, new_data,
                         changed_columns, actor_id, actor_type, request_id)
  VALUES (
    CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid ELSE (r->>'business_id')::uuid END,
    TG_TABLE_NAME,
    (SELECT jsonb_object_agg(k, r -> k) FROM unnest(TG_ARGV) AS k),
    act, o, n, changed,
    nullif(current_setting('app.actor_id',   true), '')::uuid,
    nullif(current_setting('app.actor_type', true), ''),
    nullif(current_setting('app.request_id', true), ''));
  RETURN NULL;                                       -- AFTER trigger, return value is ignored
END $$;

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON practitioner_services
  FOR EACH ROW EXECUTE FUNCTION audit_row('business_id', 'practitioner_id', 'service_id');
-- repeat for every table (including appointment_series), passing its primary key columns
```

Each request sets the actor next to the tenant, in the same transaction:

```sql
SELECT set_config('app.business_id', $1, true),
       set_config('app.actor_id',    $2, true),
       set_config('app.actor_type',  $3, true),
       set_config('app.request_id',  $4, true);
```

**Making it tamper-resistant**

- The app role gets `SELECT` on `audit_log` and nothing else. Only the trigger function, which is `SECURITY DEFINER` and owned by the migration role, can insert.
- Enable RLS on `audit_log` with a read policy `USING (business_id = current_setting('app.business_id', true)::uuid)`. Do not `FORCE` it, so the function owner can still insert.
- Nobody updates or deletes audit rows. Pruning, if you ever need it, is a partition drop by the admin role.
- `actor_id` comes from a setting the app writes, so it is only as trustworthy as the app. The row itself (what changed and when) comes from the database and is trustworthy.

**Cost and size**

- `old_data` and `new_data` hold whole rows, which is simple and makes any point in time reconstructable, but it roughly doubles write volume. If that hurts, store only the changed columns in `old_data` and `new_data`.
- Range-partition `audit_log` by `occurred_at` (monthly) once it gets large.
- Customer name, email and phone are copied into the log. Apply the same retention and erasure rules to it as to the source tables (see Soft deletes, Purging).
