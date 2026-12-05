## indexes and query patterns

Indexes already in the sections above cover most lookups. This table maps each main query to the index that serves it, then the extra indexes to add. Every query is tenant-scoped, so `business_id` leads wherever the query starts from the business.

| Query pattern | Served by |
|---|---|
| Business calendar for a date range: `WHERE business_id = $1 AND starts_at >= $2 AND starts_at < $3 AND deleted_at IS NULL` | `appointments_business_start_idx` |
| One practitioner's day or week, any status | `appointments_practitioner_start_idx` (new) |
| Is this practitioner free? (overlap check on pending/confirmed) | the gist index behind the `EXCLUDE` constraint, when the query repeats its `WHERE status IN ('pending','confirmed') AND deleted_at IS NULL` and uses `tstzrange(starts_at, ends_at) && $range` |
| A customer's history or upcoming bookings | `appointments_customer_idx` |
| Customer lookup by email (booking form, login) | `customers_email_live` |
| Customer lookup by phone (front desk) | `customers_phone_idx` (new) |
| Customer search by name fragment | `customers_name_trgm_idx` (new) |
| Public booking page by slug | `businesses_slug_live` |
| Who can do this service? / what can this person do? | `practitioner_services` PK, plus `practitioner_services_service_idx` (new) for the reverse direction |
| Availability: a practitioner's hours for a weekday | `practitioner_hours_practitioner_idx` |
| Reminder job: bookings starting soon, across all businesses | `appointments_upcoming_idx` (new) |
| Occurrences of one series | `appointments_series_occurrence_live` |
| Daily job: open-ended series that need extending | `appointment_series_open_idx` |
| Payments for an appointment, and refunds of a payment | `payments_appointment_idx`, `payments_refund_of_idx` |
| Webhook lookup by provider reference | `UNIQUE (provider, provider_ref)` |
| History of one row, or of one business | `audit_log_row_idx`, `audit_log_business_time_idx` |

```sql
-- practitioner schedule view: all statuses, newest-first or oldest-first both work
CREATE INDEX appointments_practitioner_start_idx
  ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;

-- reminders and no-show sweeps: only rows that can still happen
CREATE INDEX appointments_upcoming_idx
  ON appointments (starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

-- front-desk phone lookup
CREATE INDEX customers_phone_idx
  ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

-- "contains" name search; needs the pg_trgm extension
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX customers_name_trgm_idx
  ON customers USING gin (name gin_trgm_ops)
  WHERE deleted_at IS NULL;
-- query: WHERE business_id = $1 AND deleted_at IS NULL AND name ILIKE '%' || $2 || '%'

-- reverse lookup: practitioners for a service (the PK starts with practitioner_id)
CREATE INDEX practitioner_services_service_idx
  ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;
```

Notes:

- **The queries must repeat the index's `WHERE`.** Postgres only uses a partial index when the query's predicate implies the index's, so keep `deleted_at IS NULL` in every query. That is also the rule from the soft-delete section.
- **The trigram index is not tenant-leading.** It narrows by name across all businesses, then filters by `business_id`. That is fine for typical sizes. If one tenant dominates, add `btree_gin` and index `(business_id, name gin_trgm_ops)`.
- **`appointments_service_idx` is there for the foreign key**, so deleting or reporting on a service doesn't scan appointments. Drop it if you never do either.
- **Each index costs writes**, and every row change is also audited. These were kept to ones tied to a named query. Check `pg_stat_user_indexes` after launch and drop any with zero scans.
- None of this has been run against a live Postgres, so confirm the plans with `EXPLAIN` on realistic data.
