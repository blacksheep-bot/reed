## Indexes

Main query patterns and the index that serves each. Most already exist above. Two are added here (marked new).

| Query pattern | Index |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments (business_id, starts_at)` |
| One practitioner's calendar / availability check (`practitioner_id`, `starts_at` range) | **new** `appointments (practitioner_id, starts_at) WHERE deleted_at IS NULL` |
| Overlap check when booking | the `EXCLUDE USING gist` index; queries must repeat its `WHERE` (live, `pending`/`confirmed`) to use it |
| Customer's booking history | `appointments (customer_id, starts_at)` |
| Working hours when generating slots | `practitioners_working_hours (business_id, practitioner_id, weekday)` |
| Look up business by slug, practitioner or customer by email | partial unique indexes on live rows |
| Series: active series per business, nightly extension | `appointment_series (business_id, status) WHERE deleted_at IS NULL` |
| Series: occurrences of a series, idempotent regeneration | `appointments_series_slot (series_id, occurrence_date)` |
| Payments for an appointment, balances | `payments (business_id, appointment_id)` |
| Refunds against a deposit | `payments (refunds_payment_id) WHERE refunds_payment_id IS NOT NULL` |
| Webhook replay and retry lookups | unique `(business_id, provider, provider_ref)` and `(business_id, idempotency_key)` |
| Audit history of a row, or of a business | `audit_log (table_name, row_id, occurred_at DESC)` and `(business_id, occurred_at DESC)` |

```sql
-- new: practitioner calendar and "who is free" queries
CREATE INDEX appointments_practitioner_time ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;

-- new: reminder job scans upcoming bookings across all businesses
CREATE INDEX appointments_upcoming ON appointments (starts_at)
  WHERE status IN ('pending','confirmed') AND deleted_at IS NULL;
```

Notes:

- **Foreign keys are not indexed automatically in Postgres.** Only `customer_id` and `series_id` lookups are covered above. Add indexes on `service_id` if you list bookings per service. They matter on delete or update of the parent row too.
- **Range queries read `starts_at >= $from AND starts_at < $to`.** Don't wrap the column in a function, or the index is skipped.
- **Don't index `status` alone.** It has few values. The partial indexes above cover the useful subsets.
- Revisit once there is real data: check `EXPLAIN (ANALYZE)` on the calendar and availability queries before adding more.
