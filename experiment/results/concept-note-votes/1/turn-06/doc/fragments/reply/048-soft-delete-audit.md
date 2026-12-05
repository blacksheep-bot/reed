## Soft deletes and audit log

### Soft deletes

Every table gets two columns: `deleted_at timestamptz` (null = live) and `deleted_by uuid` (the acting user, null if unknown). That covers `businesses`, `practitioners`, `practitioner_working_hours`, `practitioner_time_off`, `services`, `practitioner_services`, `customers`, `tags`, `customer_tags`, `appointments` and `payments`. The app deletes with `UPDATE ... SET deleted_at = now()` and every read filters `deleted_at IS NULL`. Create a `<table>_live` view per table, or use a query-layer default scope, so the filter isn't forgotten. Revoke `DELETE` from the app role so a hard delete can't happen by accident.

Uniqueness and exclusion rules must ignore deleted rows, or a deleted row would block its replacement. Change these:

| table | was | becomes |
|---|---|---|
| businesses | `slug` UNIQUE | unique index on `(slug)` WHERE `deleted_at IS NULL` |
| practitioners | UNIQUE `(business_id, email)` | same columns, partial WHERE `deleted_at IS NULL` |
| customers | UNIQUE `(business_id, email)` | same, partial |
| tags | UNIQUE `(business_id, name)` | same, partial |
| practitioner_services | PK `(practitioner_id, service_id)` | surrogate `id uuid` PK, plus partial unique index on `(practitioner_id, service_id)` |
| customer_tags | PK `(customer_id, tag_id)` | surrogate `id uuid` PK, plus partial unique index on `(customer_id, tag_id)` |
| appointments | `no_practitioner_overlap` WHERE status in (...) | add `AND deleted_at IS NULL` to the WHERE clause |

Keep these as they are, so history stays resolvable:

- **`UNIQUE (business_id, id)`** (the targets of the composite FKs) stays a full constraint. Soft-deleted rows still exist, so child rows keep a valid reference.
- **`payments.idempotency_key` and `provider_payment_id`** stay fully unique. A deleted payment must never let a retry charge again.

Related rules:

- **No automatic cascade.** `ON DELETE CASCADE` only fires on hard deletes, so it no longer does anything useful. The app (or a trigger) soft-deletes children explicitly. Deleting a customer should also soft-delete their `customer_tags`, and probably their future appointments, in one transaction.
- **Deleting a parent that has live children** should be refused or cascaded by policy. Don't leave live appointments pointing at a deleted practitioner.
- **Restore** is `SET deleted_at = NULL, deleted_by = NULL`. It fails if a live row now holds the same email, slug or name. That is the right behaviour.
- **`is_active` stays** for "temporarily hidden, still bookable in history". `deleted_at` means "removed".
- **Payments are the exception in spirit.** The ledger is append-only and should rarely be soft-deleted. Soft delete exists for data-entry mistakes, and the audit log records it. Never delete a `succeeded` payment that has no matching refund.
- **Hard purge** (e.g. GDPR erasure) is a separate privileged job. It also redacts the matching `audit_log` rows' `old_data`/`new_data`.

### Audit log

One append-only table, filled by triggers so no code path can skip it.

**audit_log**

| column | type | notes |
|---|---|---|
| id | bigint PK | `GENERATED ALWAYS AS IDENTITY`; gives a stable order |
| business_id | uuid | tenant of the changed row (`id` for `businesses`); no FK, so entries survive a purge |
| table_name | text NOT NULL | |
| row_id | text NOT NULL | primary key of the changed row, as text (works for composite keys) |
| action | text NOT NULL | CHECK in (`insert`,`update`,`soft_delete`,`restore`,`delete`) |
| old_data | jsonb | null on insert |
| new_data | jsonb | null on delete |
| changed_fields | text[] | column names that differ, for updates |
| actor_id | uuid | from `app.user_id`; null for system jobs |
| request_id | text | from `app.request_id`, to group changes made by one request |
| created_at | timestamptz NOT NULL | default `clock_timestamp()` |

```sql
CREATE FUNCTION audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  r jsonb := COALESCE(n, o);
  act text;
BEGIN
  act := CASE
    WHEN TG_OP = 'INSERT' THEN 'insert'
    WHEN TG_OP = 'DELETE' THEN 'delete'
    WHEN o->>'deleted_at' IS NULL AND n->>'deleted_at' IS NOT NULL THEN 'soft_delete'
    WHEN o->>'deleted_at' IS NOT NULL AND n->>'deleted_at' IS NULL THEN 'restore'
    ELSE 'update' END;

  -- skip no-op updates
  IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;

  INSERT INTO audit_log (business_id, table_name, row_id, action, old_data, new_data,
                         changed_fields, actor_id, request_id)
  VALUES (
    COALESCE((r->>'business_id')::uuid, CASE WHEN TG_TABLE_NAME = 'businesses' THEN (r->>'id')::uuid END),
    TG_TABLE_NAME,
    COALESCE(r->>'id', r->>'customer_id' || ':' || (r->>'tag_id')),
    act, o, n,
    CASE WHEN TG_OP = 'UPDATE'
         THEN (SELECT array_agg(k) FROM jsonb_object_keys(n) k WHERE n->k IS DISTINCT FROM o->k) END,
    NULLIF(current_setting('app.user_id', true), '')::uuid,
    NULLIF(current_setting('app.request_id', true), '')
  );
  RETURN NULL;
END $$;

-- repeat for each table
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION audit_row();
```

Make the log tamper-resistant:

```sql
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, app_role;
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
```

Details:

- **The app sets context per transaction:** `SET LOCAL app.user_id = '...'` and `SET LOCAL app.request_id = '...'`, next to the existing `app.business_id`.
- **`audit_log` has no soft delete and no audit trigger on itself.** It is the one table exempt from "everything".
- **Indexes:** `(business_id, table_name, row_id, id)` for "history of this row", and `(business_id, created_at)` for "recent activity".
- **RLS:** enable it with the same `business_id` policy, but give it `SELECT` and `INSERT` only. Rows with null `business_id` (system jobs) are visible only to an admin role.
- **Volume:** the table grows fast. Partition by month on `created_at` once it gets big, and archive old partitions rather than deleting rows.
- **Sensitive data:** `old_data`/`new_data` hold full rows, including customer emails, phones and notes. Treat the log with the same access controls as the source tables, and consider excluding `customers.notes` from the snapshot.
