## Indexes and query patterns

Most indexes are declared next to their tables above. This section maps each common query to the index that serves it, and adds the few that were missing. Every query should filter by `business_id` (or a row id that already implies it).

| Query pattern | Index |
|---|---|
| Practitioner's calendar for a day or week | `appointments_practitioner_start_idx (practitioner_id, starts_at)` |
| Business-wide agenda for a date range | `appointments_business_start_idx (business_id, starts_at)` |
| Customer's booking history, newest first | `appointments_customer_idx (customer_id, starts_at DESC)` |
| "Is this slot free?" overlap check | The `EXCLUDE` GiST index. It only helps when the query repeats its `WHERE` (`status IN ('pending','confirmed') AND deleted_at IS NULL`). |
| Reminder job: upcoming active bookings | `appointments_upcoming_idx` (new, below) |
| Working hours for a practitioner and weekday | `practitioner_working_hours_idx` |
| Customer lookup by email (booking form, login) | `customers_email_live_idx` |
| Customer lookup by phone (front desk) | `customers_phone_live_idx` (new, below) |
| Public booking page by slug | `businesses_slug_live_idx` |
| Payments and balance for an appointment | `payments_appointment_idx`, and the refund trigger uses `payments_refund_of_idx` |
| Webhook handling and double-submit protection | `UNIQUE (provider, provider_ref)` and `UNIQUE (business_id, idempotency_key)` |
| Series generator: which series need more occurrences | `appointment_series_open_idx` |
| Occurrences of one series | `appointments_series_occurrence_idx` |
| History of one row | `audit_log_row_idx (table_name, row_id, occurred_at)` |
| Recent changes in a business | `audit_log_business_idx` |

```sql
-- Reminders and "what's next": small, because it leaves out finished and deleted rows
CREATE INDEX appointments_upcoming_idx ON appointments (starts_at)
  WHERE status IN ('pending', 'confirmed') AND deleted_at IS NULL;

-- Front-desk phone search among live customers
CREATE INDEX customers_phone_live_idx ON customers (business_id, phone)
  WHERE deleted_at IS NULL AND phone IS NOT NULL;

-- Service picker: active services per business
CREATE INDEX services_active_idx ON services (business_id, name)
  WHERE is_active AND deleted_at IS NULL;

-- Practitioners offering a service (reverse of the primary key)
CREATE INDEX practitioner_services_service_idx ON practitioner_services (service_id, practitioner_id)
  WHERE deleted_at IS NULL;
```

Notes:

- Foreign keys are not indexed automatically in Postgres. The composite FKs on `appointments` are covered by the calendar indexes above, but `series_id` and `customer_id` on `payments` and `appointment_series` have no index. Add them if cascades or lookups on those columns get slow.
- Calendar queries that hide deleted rows work with the plain indexes above, because most rows are live. Only add `WHERE deleted_at IS NULL` variants if soft-deleted rows become a large share of the table.
- For name search (`ILIKE '%smith%'`), add `pg_trgm` and a GIN index on `customers (name gin_trgm_ops)`. It isn't included because it needs another extension.
