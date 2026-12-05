## Soft deletes

Every table above has `deleted_at timestamptz` (NULL = live). Rows are never removed by the app; "delete" means setting `deleted_at`.

```sql
-- delete / restore (the audit trigger records these as 'soft_delete' / 'restore')
UPDATE customers SET deleted_at = now()  WHERE business_id = $1 AND id = $2;
UPDATE customers SET deleted_at = NULL   WHERE business_id = $1 AND id = $2;

-- every read filters on live rows
SELECT * FROM customers WHERE business_id = $1 AND deleted_at IS NULL;
```

What changes because of soft deletes:

- **Unique rules are partial.** Slugs and emails are unique only among live rows (`... WHERE deleted_at IS NULL`), so a deleted customer's email can be reused. The `(business_id, id)` keys that composite FKs point at stay as full unique constraints, because FKs can't target partial indexes.
- **No double-booking** ignores soft-deleted appointments (`deleted_at IS NULL` added to the exclusion constraint's `WHERE`).
- **Refunds** can't target a soft-deleted deposit, and soft-deleted refunds don't count against the deposit's cap.
- **Join rows** (`practitioner_services`) keep their primary keys, so re-adding a removed link is an update that clears `deleted_at`, not an insert.
- **Nothing cascades.** `ON DELETE CASCADE` only fires on a real `DELETE`. Soft-deleting a customer does not hide their appointments; the app must delete or filter children itself.
- **Series**: soft-deleting an `appointment_series` stops `generate_series_occurrences` from adding more, but existing occurrences stay until cancelled or deleted themselves.
