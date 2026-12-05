## Soft deletes

Every table gets a `deleted_at` column. `NULL` means live; a timestamp means deleted. Rows are never physically removed in normal operation.

```sql
-- repeat for every table: businesses, practitioners, practitioners_working_hours, services,
-- practitioners_services, customers, tags, customer_tags, appointments, payments
ALTER TABLE customers ADD COLUMN deleted_at timestamptz;
ALTER TABLE customers ADD COLUMN deleted_by bigint;  -- practitioner id, optional
```

Changes this forces on the schema above:

- **Uniques become partial**, so a deleted row doesn't block reuse of its name or email:

  ```sql
  -- was UNIQUE (business_id, name) etc.
  CREATE UNIQUE INDEX tags_name_live         ON tags (business_id, name)            WHERE deleted_at IS NULL;
  CREATE UNIQUE INDEX customers_email_live   ON customers (business_id, email)      WHERE deleted_at IS NULL AND email IS NOT NULL;
  CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;
  CREATE UNIQUE INDEX businesses_slug_live   ON businesses (slug)                   WHERE deleted_at IS NULL;
  ```

  Keep `UNIQUE (business_id, id)`: composite FKs need it, and ids are never reused.
- **Join tables** (`practitioners_services`, `customer_tags`): the PK `(customer_id, tag_id)` would block re-tagging after an untag. Replace it with a surrogate `id` PK plus `UNIQUE (business_id, customer_id, tag_id) WHERE deleted_at IS NULL`. Do the same for `practitioners_services`.
- **Double-booking** only counts live bookings: change the exclusion constraint's `WHERE` to `status = 'booked' AND deleted_at IS NULL`.
- **Payments** are a ledger. Add `deleted_at` for consistency, but prefer a `failed` status or an offsetting refund; exclude deleted rows from the net-paid query with `AND deleted_at IS NULL`.
- **Hard deletes are blocked.** A `BEFORE DELETE` trigger turns `DELETE` into a soft delete:

  ```sql
  CREATE FUNCTION soft_delete_instead() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE ctid = $1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      USING OLD.ctid;
    RETURN NULL;  -- cancel the physical delete
  END $$;

  CREATE TRIGGER customers_soft_delete BEFORE DELETE ON customers
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL) EXECUTE FUNCTION soft_delete_instead();
  ```

  Rows already soft-deleted can still be purged by a retention job that disables the trigger (`SET session_replication_role = replica` as a privileged role).
- **`ON DELETE CASCADE` no longer fires**, because nothing is physically deleted. Cascade in the app or a trigger: deleting a customer soft-deletes their `customer_tags`. Appointments are left alone (history), and `ON DELETE RESTRICT` stays as a backstop.
- **Live rows must not point at deleted parents.** Composite FKs still resolve (the parent row exists), so enforce this on insert and update with a trigger or in the app.
- **Reads** use views so queries can't forget the filter:

  ```sql
  CREATE VIEW customers_live WITH (security_invoker = true) AS
    SELECT * FROM customers WHERE deleted_at IS NULL;
  ```

  Restore with `UPDATE ... SET deleted_at = NULL, deleted_by = NULL`; a restore fails if it would collide with a live unique.
