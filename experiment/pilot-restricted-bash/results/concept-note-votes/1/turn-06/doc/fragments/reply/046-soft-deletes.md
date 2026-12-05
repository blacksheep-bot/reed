## soft deletes (every table)

Every table, including `businesses`, both join tables and `payments`, has `deleted_at timestamptz` (null = live). Like `created_at`, it is omitted from the other tables above for brevity. `practitioners`, `customers` and `tags` already showed it. `is_active` and `is_bookable` stay: they mean "temporarily off", `deleted_at` means "removed".

```sql
-- applied to all tables (businesses, practitioners, practitioner_working_hours, services,
-- practitioner_services, customers, tags, customer_tags, appointments, payments)
alter table customers add column deleted_at timestamptz;
```

Rules that make it work:

- **Uniqueness only among live rows.** Business-rule uniques become partial: `unique (business_id, email) where deleted_at is null`, same for `businesses.slug`, `practitioners.email`, `customers.email`, `tags (business_id, name)`. The PKs of `practitioner_services` and `customer_tags` are (`practitioner_id`, `service_id`) and (`customer_id`, `tag_id`), so re-adding a removed link would collide. Give those tables a surrogate `id` PK plus a partial unique index on the pair `where deleted_at is null`. Keep `unique (id, business_id)` (the composite FK target), `idempotency_key` and `(provider, provider_payment_id)` unconditional.
- **No cascade.** Postgres FKs ignore `deleted_at`. Soft-deleting a parent does not touch children, so the app (or a trigger) must cascade it where wanted: a business takes its practitioners, services, customers and appointments with it, and a customer takes its `customer_tags`. Past appointments keep pointing at soft-deleted practitioners, services and customers, so history still renders.
- **Double-booking constraint:** add `and deleted_at is null` to the exclusion constraint's `where`, so a deleted appointment frees the slot.
- **Payments are the exception in practice.** A `succeeded` row must never be deleted, since it is money history. A trigger rejects setting `deleted_at` on a succeeded payment. `pending` and `failed` rows may be hidden. The derived-amounts query is unaffected.
- **Reading live data:** the app must always filter. To make that hard to forget, expose views (`create view live_customers as select * from customers where deleted_at is null`) or add `deleted_at is null` to the RLS policy. Add `where deleted_at is null` to hot-path indexes such as `(business_id, starts_at)`.
- **Restore** is `update ... set deleted_at = null`, and fails if it would break a partial unique index. The app then reports the conflict.
- **Purge:** a scheduled job hard-deletes rows soft-deleted longer than the retention period (say 90 days), children first. Erasure requests for customers still use anonymisation (see the audit log for PII).
