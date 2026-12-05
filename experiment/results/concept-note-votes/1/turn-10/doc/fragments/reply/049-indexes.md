## Indexes

Primary keys, `UNIQUE` constraints and the `no_practitioner_overlap` exclusion constraint already create indexes. The ones below are the extras, grouped by the query they serve. Because of soft delete, most are **partial** (`WHERE deleted_at IS NULL`), which keeps them small and matches the `_live` views. Tenant indexes lead with `business_id`, which is also what the RLS policy filters on. This section replaces the shorter index notes in the appointments, payments and recurring sections.

| query pattern | index | notes |
|---|---|---|
| Calendar: one practitioner's day or week | `appointments (practitioner_id, starts_at)` WHERE `deleted_at IS NULL` | The exclusion constraint's gist index also serves range overlap checks (availability search), but it can't sort or do equality on `starts_at` |
| Calendar: whole business, by date range | `appointments (business_id, starts_at)` WHERE `deleted_at IS NULL` | Covers the dashboard and "today's bookings" |
| Customer history and next visit | `appointments (customer_id, starts_at DESC)` WHERE `deleted_at IS NULL` | Also serves the FK check when a customer is deleted |
| Work queues by status (pending deposits to expire, reminders) | `appointments (business_id, status, starts_at)` WHERE `deleted_at IS NULL AND status IN ('pending','confirmed')` | Finished and cancelled visits stay out of the index |
| Appointments of a service | `appointments (service_id)` | Only needed to check FKs when a service is deleted and for "bookings per service" reports; skip if those are rare |
| Occurrences of a series | `appointments (series_id, starts_at)` WHERE `series_id IS NOT NULL` | The `(series_id, occurrence_date)` unique index already covers the job's dedupe |
| Public booking page lookup | `businesses (slug)` partial unique | Already created by the soft-delete change |
| Practitioner list for a business | `practitioners (business_id)` WHERE `deleted_at IS NULL AND is_active` | Small table; the unique `(business_id, email)` index would also work |
| Working hours for a day | `practitioner_working_hours (practitioner_id, weekday)` | Lookup during slot generation |
| Time off overlapping a range | `practitioner_time_off USING gist (practitioner_id, period)` WHERE `deleted_at IS NULL` | Needs `btree_gist`, already installed |
| Who can perform a service | `practitioner_services (service_id, practitioner_id)` WHERE `deleted_at IS NULL` | The reverse direction is covered by the partial unique `(practitioner_id, service_id)` |
| Service menu | `services (business_id, name)` WHERE `deleted_at IS NULL AND is_active` | |
| Customer search | `customers (business_id, lower(name) text_pattern_ops)`; `customers (business_id, phone)` | Email is covered by its unique index. Add a `pg_trgm` GIN index on `name` if you need "contains" search |
| Payments for an appointment | `payments (appointment_id)` | Used for the balance and `payment_status` |
| Refunds of a payment | `payments (refund_of)` WHERE `refund_of IS NOT NULL` | Used for the refund-total check |
| Stuck gateway payments | `payments (business_id, created_at)` WHERE `status = 'pending'` | For the reconciliation job |
| Series generation job | `appointment_series (business_id, status, generated_through)` WHERE `deleted_at IS NULL AND status = 'active'` | |
| Series conflicts to review | `appointment_series_conflicts (business_id, created_at)` | |
| Row history and recent activity | `audit_log (business_id, table_name, row_id, id)`; `audit_log (business_id, created_at)` | As in the audit section |

Example of the first two:

```sql
CREATE INDEX appt_by_practitioner ON appointments (practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appt_by_business_date ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
```

Guidelines:

- **Index foreign keys.** Postgres doesn't do it for you, and it's what makes parent deletes and the soft-delete child checks fast. The indexes above lead with `practitioner_id` or `customer_id` rather than `(business_id, ...)`. That is fine for lookups because the ids are globally unique, and RLS adds `business_id = ...` as a filter on the result. Postgres only needs the index for the FK check on the child side, and a leading id column serves that.
- **Write cost.** `appointments` is the busiest table and has five or so indexes. Add the work-queue and `service_id` indexes only when a query needs them.
- **Check with `EXPLAIN (ANALYZE, BUFFERS)`** on realistic data before adding more, and drop any index `pg_stat_user_indexes` shows as unused.
- **Create on live tables with `CREATE INDEX CONCURRENTLY`.**
