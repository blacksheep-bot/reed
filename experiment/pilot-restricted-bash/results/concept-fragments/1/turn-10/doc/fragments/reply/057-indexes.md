## Indexes

Most indexes are declared next to their tables above. This section maps them to the main query patterns and adds the few that were missing. Indexes are partial on `deleted_at IS NULL` where the query only wants live rows, which keeps them small.

| Query pattern | Index that serves it |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments_business_start_idx` |
| One practitioner's schedule, and the availability check for free slots | `appointments_practitioner_start_idx` |
| Overlap check when booking | The `EXCLUDE USING gist` index on `appointments` (no extra index needed) |
| A customer's history, newest first | `appointments_customer_idx` |
| Occurrences of a series, and idempotent regeneration | `UNIQUE (series_id, original_starts_at)` |
| Series for a customer | `appointment_series_customer_idx` |
| Find customer by email, practitioner by email, business by slug | The partial unique indexes `customers_email_live`, `practitioners_email_live`, `businesses_slug_live` |
| Find customer by phone (reception desk lookup) | `customers_phone_idx` (new) |
| Search customers by name | `customers_name_trgm_idx` (new, optional) |
| Working hours for a practitioner on a weekday | `practitioner_working_hours_idx` |
| Which practitioners offer a service | `practitioner_services_service_idx` (new); the reverse direction uses `practitioner_services_live` |
| Active service list for a booking page | `services_active_idx` (new) |
| Payments for an appointment, refunds of a deposit | `payments_appointment_idx`, `payments_parent_idx` |
| Webhook and retry dedupe | `UNIQUE (provider, provider_ref)`, `UNIQUE (business_id, idempotency_key)` |
| History of one row, or of one business | `audit_log_row_idx`, `audit_log_business_idx` |

```sql
-- new indexes
CREATE INDEX customers_phone_idx ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

CREATE INDEX services_active_idx ON services (business_id, name)
  WHERE deleted_at IS NULL AND is_active;

CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id)
  WHERE deleted_at IS NULL;

-- optional: fuzzy name search ("jon" finds "Jonathan")
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX customers_name_trgm_idx ON customers USING gin (name gin_trgm_ops)
  WHERE deleted_at IS NULL;

-- the calendar indexes only ever serve live rows, so make them partial
-- (replaces the plain versions in the appointments section)
DROP INDEX appointments_business_start_idx;
DROP INDEX appointments_practitioner_start_idx;
CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_practitioner_start_idx ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
```

Typical calendar query these serve:

```sql
SELECT id, practitioner_id, customer_id, starts_at, ends_at, status
FROM appointments
WHERE business_id = $1
  AND starts_at >= $2 AND starts_at < $3      -- day or week bounds, converted from the business timezone
  AND deleted_at IS NULL
ORDER BY starts_at;
```

Notes: the composite foreign keys don't need their own indexes. Soft deletes mean parent rows are never hard-deleted, and the lookups above already lead with the same columns. Filtering by `status` on top of these is cheap, so there is no status index. Check with `EXPLAIN` once real data exists, and drop any index that `pg_stat_user_indexes` shows unused.
