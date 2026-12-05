## Soft deletes

Every table, including the join tables and `appointment_series`, has `deleted_at timestamptz` (NULL means live). Deleting is `UPDATE ... SET deleted_at = now()`, and restoring sets it back to NULL. The application role gets no `DELETE` privilege, so a hard delete can only come from the admin role (see Purging).

**Rules that follow from this**

- **Uniqueness ignores deleted rows.** Every business-key unique constraint becomes a partial unique index `WHERE deleted_at IS NULL`: `businesses.slug`, `practitioners (business_id, email)`, `customers (business_id, email)`. A deleted customer's email can be reused. Restoring the old row then fails if the key is taken again, and the app should show that as a conflict.
- **Keys that are not business keys stay unconditional.** The primary keys, `UNIQUE (business_id, id)`, the payment provider and idempotency keys, and `(business_id, series_id, occurrence_date)` on `appointments` all still count deleted rows. The last one is what stops a deleted occurrence from being regenerated.
- **Join tables restore instead of re-inserting.** `practitioner_services` keeps its natural primary key, so adding a pair that was removed clears `deleted_at` (`INSERT ... ON CONFLICT (...) DO UPDATE SET deleted_at = NULL`).
- **No cascades.** Foreign keys are `NO ACTION`, and a soft delete does not touch child rows. Deleting an `appointment_series` therefore does not delete its occurrences. The app does that explicitly for future ones (see Recurring appointments). Children of a deleted parent are hidden by filtering the parent, not by deleting them. This is what keeps restore a single-row operation.
- **Parent deletes are checked in the app.** Soft-deleting a practitioner, service or customer should be refused, or ask for confirmation, while it has future non-cancelled appointments. The foreign keys cannot see `deleted_at`, so the database will not stop it.
- **Queries must filter.** Every read adds `deleted_at IS NULL` on each table it touches, including joined ones. To avoid forgetting, expose live-only views and have the app read from them:

```sql
CREATE VIEW customers_live WITH (security_invoker = true) AS
  SELECT * FROM customers WHERE deleted_at IS NULL;   -- security_invoker needs PG15+
```

- **RLS does not hide deleted rows.** The tenant policy stays as it is, because restore and the audit trail need to see them.
- **Indexes:** replace the plain indexes on `appointments` and `payments`/`refunds` with partial ones `WHERE deleted_at IS NULL`, since almost every query is for live rows.
- **Money tables:** on `payments` and `refunds`, `deleted_at` only hides a row entered by mistake. It never counts as a refund, and net-paid sums ignore it.
- **`active` is separate.** Retiring a practitioner or service (`active = false`) keeps it in history and reports. Deleting it removes it from everything.

**Purging.** Soft-deleted rows are kept for a retention period you choose, then removed by an admin job (for example a customer's erasure request under GDPR). The job runs as the admin role and writes a `hard_delete` row to the audit log first. Note that the audit log keeps `old_data` copies of the row, so erasure also means redacting those entries.
