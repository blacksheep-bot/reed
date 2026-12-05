## Indexes

The indexes below are grouped by the query they serve. Most are defined next to their tables above. The ones marked **new** fill gaps and are defined here. All queries filter on `business_id` or a tenant-scoped parent id, as noted in the rationale.

| Query pattern | Index |
|---|---|
| Calendar view: a business's appointments in a date range | `appointments_business_start_idx (business_id, starts_at)` |
| One practitioner's day or week, and availability lookups | `appointments_practitioner_start_idx (practitioner_id, starts_at)` |
| Overlap check when booking | the `EXCLUDE USING gist` constraint's own index |
| A customer's history, newest first | `appointments_customer_idx (customer_id, starts_at DESC)` |
| Upcoming reminders and confirmations | **new** `appointments_upcoming_idx` (partial, live pending/confirmed only) |
| All occurrences of a series | the `UNIQUE (series_id, occurrence_date)` index |
| Daily job: series that need more occurrences | **new** `appointment_series_open_idx` (partial, live series) |
| Time off overlapping a slot | `practitioner_time_off_idx` (gist on `practitioner_id, during`) |
| A practitioner's working hours for a weekday | **new** `working_hours_lookup_idx (practitioner_id, weekday)` |
| Who can perform a service | **new** `practitioner_services_service_idx (service_id)`. The primary key already covers the reverse lookup. |
| Public booking page by slug, login by email, customer lookup by email | the partial unique indexes on live `slug` and `email` |
| Payments for an appointment, and refunds for a deposit | `payments_appointment_idx`, `payments_refunds_idx` |
| Webhook idempotency | `UNIQUE (provider, provider_ref)` |
| History of one record, and recent activity per business | `audit_log_record_idx`, `audit_log_business_idx` |

```sql
-- New indexes
CREATE INDEX appointments_upcoming_idx ON appointments (business_id, starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

CREATE INDEX appointment_series_open_idx ON appointment_series (generated_through)
  WHERE deleted_at IS NULL AND until_date IS NULL AND max_count IS NULL;  -- open-ended series only

CREATE INDEX working_hours_lookup_idx ON practitioner_working_hours (practitioner_id, weekday)
  WHERE deleted_at IS NULL;

CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id)
  WHERE deleted_at IS NULL;
```

Notes:
- The exclusion constraint doubles as the practitioner-and-time index. Don't add another gist index on the same columns.
- Foreign keys don't create indexes in Postgres. The composite FKs to `(business_id, id)` are served by the parents' unique keys, but the child side is only indexed where listed above. Add one if you start deleting parents often.
- The `appointment_series_open_idx` predicate only fits open-ended series. Series with `until_date` or `max_count` also need extending until they end, so the daily job should drop the open-ended condition if you want it to cover those too.
- These index definitions have not been run against Postgres.
