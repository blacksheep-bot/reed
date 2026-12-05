## Indexes

Most indexes sit next to their tables above. This section maps each common query to the index that serves it, and adds the ones that were missing. All are partial on `deleted_at IS NULL` and lead with `business_id`, so they stay small and tenant-scoped.

| Query pattern | Index |
|---|---|
| Business calendar for a day or week (`business_id`, `starts_at` range) | `appointments (business_id, starts_at)` |
| One practitioner's calendar (new) | `appointments (business_id, practitioner_id, starts_at)` |
| Is this slot free? (booking-time conflict check) | The `EXCLUDE` constraint's gist index on `(practitioner_id, tstzrange)`. It only covers `pending`/`confirmed` rows, which is what a conflict check needs. |
| A customer's appointment history | `appointments (business_id, customer_id, starts_at DESC)` |
| Pending bookings awaiting confirmation (new) | `appointments (business_id, starts_at) WHERE status = 'pending'` |
| Occurrences of one series | `appointments (business_id, series_id, starts_at)`, and `UNIQUE (series_id, occurrence_date)` for the generator |
| A practitioner's working hours for a weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` |
| Which practitioners offer a service (new) | `practitioner_services (business_id, service_id)`. The PK already covers the reverse direction. |
| Customer lookup by email (login, dedupe) | `customers_email_live` (unique) |
| Customer lookup by phone (new) | `customers (business_id, phone)` |
| Business by slug (public booking page) | `businesses_slug_live` (unique) |
| Payments for an appointment, refunds for a payment | `payments (business_id, appointment_id)`, `refunds (business_id, payment_id)` |
| Webhook lookup by processor id, idempotent retries | `UNIQUE (provider, provider_payment_id)`, `UNIQUE (business_id, idempotency_key)` |
| Recent activity for a business, history of one row | `audit_log (business_id, occurred_at DESC)`, `audit_log (table_name, row_id, occurred_at DESC)` |

```sql
CREATE INDEX ON appointments (business_id, practitioner_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (business_id, starts_at) WHERE status = 'pending' AND deleted_at IS NULL;
CREATE INDEX ON practitioner_services (business_id, service_id) WHERE deleted_at IS NULL;
CREATE INDEX ON customers (business_id, phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
```

Notes:
- Lists of practitioners, services and customers per business are small, so they use the `UNIQUE (business_id, id)` indexes and need nothing extra.
- Customer search by name (`ILIKE '%ann%'`) isn't served by a btree. If you need it, add `pg_trgm` and a GIN index on `name`.
- Time-range queries should use half-open bounds (`starts_at >= $from AND starts_at < $to`) so the btree is used.
- These indexes slow writes slightly. Check `pg_stat_user_indexes` after launch and drop any that stay unused.
