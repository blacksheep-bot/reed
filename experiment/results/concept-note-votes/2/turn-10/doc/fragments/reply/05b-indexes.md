## Indexes

Every index leads with `business_id` (tenant scoping, see Tenant isolation) and is partial on `deleted_at IS NULL` where the query only wants live rows. Indexes already defined in the sections above are marked "defined".

| Query pattern | Index | Notes |
|---|---|---|
| Public page lookup by slug | `businesses (slug) WHERE deleted_at IS NULL` | defined (Soft deletes), unique |
| Calendar: one practitioner's day or week | `appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL` | new; the exclusion constraint's gist index also serves overlap checks, but not range scans ordered by time |
| Business-wide schedule for a date range | `appointments (business_id, starts_at)` | defined |
| Customer history and upcoming bookings | `appointments (business_id, customer_id, starts_at)` | defined |
| Double-booking and availability overlap check | gist index behind `no_double_booking` | defined, created by the constraint |
| Reminders: upcoming `booked` appointments | `appointments (starts_at) WHERE status = 'booked' AND deleted_at IS NULL` | new; cross-tenant job, so no `business_id` lead; small because only future live bookings matter in practice |
| Practitioner availability | `practitioners_working_hours (business_id, practitioner_id, weekday)` | new |
| Who can perform a service | `practitioners_services (business_id, service_id) WHERE deleted_at IS NULL` | new; the pair unique index covers the practitioner-first direction |
| Customer search by email or phone | `customers (business_id, email)` unique partial | defined (Soft deletes); add `customers (business_id, phone)` |
| Customer search by name | `customers (business_id, lower(name) text_pattern_ops)` | new, prefix search; use `pg_trgm` GIN instead for contains-search |
| Series generation and edits | `appointments (series_id, occurrence_date)` unique partial | defined; also finds a series' future occurrences |
| Series due for extension | `appointment_series (generated_through) WHERE deleted_at IS NULL AND (until_on IS NULL OR generated_through < until_on)` | new; the nightly job |
| Payments for an appointment | `payments (business_id, appointment_id)` | defined |
| Refunds of a deposit | `payments (refund_of_id) WHERE refund_of_id IS NOT NULL` | defined |
| Webhook idempotency | `payments (provider, provider_ref)` unique partial | defined |
| Audit trail for a row, a tenant or an actor | three `audit_log` indexes | defined (Audit log) |

```sql
CREATE INDEX appointments_practitioner_day
  ON appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX appointments_reminders
  ON appointments (starts_at) WHERE status = 'booked' AND deleted_at IS NULL;
CREATE INDEX working_hours_lookup
  ON practitioners_working_hours (business_id, practitioner_id, weekday);
CREATE INDEX practitioners_services_by_service
  ON practitioners_services (business_id, service_id) WHERE deleted_at IS NULL;
CREATE INDEX customers_phone ON customers (business_id, phone) WHERE deleted_at IS NULL;
CREATE INDEX customers_name  ON customers (business_id, lower(name) text_pattern_ops) WHERE deleted_at IS NULL;
CREATE INDEX series_due
  ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND (until_on IS NULL OR generated_through < until_on);
```

Notes:

- **Replace, don't stack:** once the partial `appointments_practitioner_day` exists, drop nothing, but skip any extra `practitioner_id`-only index; foreign key columns are covered by composite indexes that lead with `business_id`.
- **Not indexed on purpose:** `status` alone (low selectivity) and `audit_log.txid` (query by `row_id` or time instead). Add them if a real query needs them.
- **Check with `EXPLAIN`** on production-sized data before adding more; each index slows writes on the busiest table.
