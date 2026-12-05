## Soft deletes and audit log

**Soft deletes.** Every table, including the join tables, gets `deleted_at timestamptz` (null = live). The app never issues `DELETE`. It sets `deleted_at` and filters on `deleted_at IS NULL`. Soft-deleted parents stay in place, so composite FKs and history (past appointments, payments) stay valid.

```sql
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','practitioners_services',
      'practitioners_working_hours','customers','appointments','payments','refunds','tags','customer_tags']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS deleted_at timestamptz', t);
  END LOOP;
END $$;

-- Hard deletes are for a maintenance role only (retention purges, erasure requests)
REVOKE DELETE ON ALL TABLES IN SCHEMA public FROM app_role;
```

Changes to existing constraints so deleted rows don't block live ones:

```sql
-- Uniqueness applies to live rows only (repeat for practitioners and customers email, tags name, businesses slug)
ALTER TABLE tags DROP CONSTRAINT tags_business_id_name_key;
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

-- A deleted appointment frees its slot
ALTER TABLE appointments DROP CONSTRAINT no_practitioner_overlap;
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (practitioner_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
  WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL);
```

- Keep `payments.provider_payment_id`, `payments.idempotency_key` and `refunds.provider_refund_id` unique across deleted rows too. Webhook idempotency must not depend on liveness.
- `customer_tags` keeps `PRIMARY KEY (customer_id, tag_id)`. Re-applying a removed tag is an upsert that clears `deleted_at`.
- Cascades are explicit. `ON DELETE CASCADE` no longer fires, so soft-deleting a tag must also soft-delete its `customer_tags` rows. Do that in app code or a trigger. Deleting a practitioner, service or customer should not touch past appointments.
- Add `deleted_at IS NULL` to the refund trigger's `payments` lookup if deleted payments shouldn't accept refunds.
- Add `WHERE deleted_at IS NULL` to hot indexes such as `appointments (business_id, starts_at)`.

**audit_log** (append-only record of every insert, update, soft delete, restore and hard delete)

| Column | Type | Notes |
|---|---|---|
| id | bigint PK | `generated always as identity` |
| occurred_at | timestamptz NOT NULL | `default now()` |
| business_id | uuid NOT NULL | tenant; for `businesses` rows it is the row's own `id`. Deliberately no FK, so the log outlives purged rows |
| table_name | text NOT NULL | |
| row_id | uuid | the row's `id`; null for join tables, whose key is in `old_data`/`new_data` |
| action | text NOT NULL | CHECK in ('insert','update','soft_delete','restore','hard_delete') |
| actor_id | uuid | practitioner from `app.actor_id`; null for system, webhook or migration changes |
| old_data, new_data | jsonb | full row before and after; null where not applicable |
| txid | bigint NOT NULL | `default txid_current()`, groups changes made in one transaction |

```sql
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  business_id uuid NOT NULL,
  table_name  text NOT NULL,
  row_id      uuid,
  action      text NOT NULL CHECK (action IN ('insert','update','soft_delete','restore','hard_delete')),
  actor_id    uuid,
  old_data    jsonb,
  new_data    jsonb,
  txid        bigint NOT NULL DEFAULT txid_current()
);
CREATE INDEX ON audit_log (business_id, table_name, row_id, occurred_at DESC);
CREATE INDEX ON audit_log (business_id, occurred_at DESC);

CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE r jsonb; act text;
BEGIN
  IF TG_OP = 'INSERT' THEN act := 'insert'; r := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN act := 'hard_delete'; r := to_jsonb(OLD);
  ELSE
    r := to_jsonb(NEW);
    act := CASE WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'soft_delete'
                WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restore'
                ELSE 'update' END;
  END IF;
  INSERT INTO audit_log (business_id, table_name, row_id, action, actor_id, old_data, new_data)
  VALUES (COALESCE((r->>'business_id')::uuid, (r->>'id')::uuid),
          TG_TABLE_NAME, (r->>'id')::uuid, act,
          NULLIF(current_setting('app.actor_id', true), '')::uuid,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','practitioners','services','practitioners_services',
      'practitioners_working_hours','customers','appointments','payments','refunds','tags','customer_tags']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit_id', t);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I
                    FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION audit_row()', t || '_audit_u', t);
  END LOOP;
END $$;

-- Append-only and tenant-scoped: select and insert policies only, so updates and deletes are denied
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_log FOR SELECT
  USING (business_id = current_setting('app.business_id')::uuid);
CREATE POLICY audit_write ON audit_log FOR INSERT
  WITH CHECK (business_id = current_setting('app.business_id')::uuid);
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_role;
```

- Set the actor next to the tenant, once per transaction: `SELECT set_config('app.actor_id', '<practitioner uuid>', true);`.
- Triggers run in the same transaction as the change, so a rolled-back change leaves no log entry and a committed one always has one.
- The log holds copies of customer data (`email`, `phone`, `notes`). An erasure request must scrub `old_data`/`new_data` through a maintenance role, so plan retention and erasure for this table too.
- Expect growth on `appointments` and `payments`. Partition `audit_log` by month on `occurred_at` once it gets large.
