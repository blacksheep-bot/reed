## Indexes

Indexes are listed by the query they serve. Every index starts with `business_id` (see Tenant scoping), and is partial on `deleted_at IS NULL` unless noted, since nearly every read is for live rows. Indexes already described on a table are repeated here so this is the complete list.

| Query pattern | Index | Notes |
|---|---|---|
| Is this practitioner free for this time range? (booking, conflict check) | the `no_practitioner_overlap` exclusion constraint, a GiST on `(practitioner_id, tstzrange(starts_at, ends_at))` | Also the double-booking guard. It only covers `pending`/`confirmed` live rows, which is what an availability check wants |
| Practitioner's calendar, including cancelled and no-show | `appointments (business_id, practitioner_id, starts_at)` | The GiST above can't serve this, because its predicate excludes cancelled rows |
| Business-wide day or week view, "today's bookings" | `appointments (business_id, starts_at)` | |
| Customer's booking history | `appointments (business_id, customer_id, starts_at DESC)` | Also serves the customer FK check |
| Bookings by service (reports, "can this service be deleted?") | `appointments (business_id, service_id, starts_at)` | Backs the composite FK to `services` |
| Open slots: working hours for a practitioner and weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` | |
| Open slots: time off overlapping a range | GiST `practitioner_time_off (practitioner_id, during)` | Needs `btree_gist` for the `uuid` column. Not tenant-leading, because `practitioner_id` is already unique to one tenant |
| Which practitioners perform service X | `practitioner_services (business_id, service_id, practitioner_id)` | The primary key covers the other direction (practitioner → services) |
| Public booking page by URL | partial unique on `businesses (slug)` | Runs before a tenant is known, so there is no `business_id` prefix |
| Customer lookup by email (login, dedupe) | partial unique `customers (business_id, email)` | Same for `practitioners (business_id, email)` |
| Customer lookup by phone | `customers (business_id, phone)` | Where `phone IS NOT NULL` as well |
| Customer search by name | optional: GIN trigram on `customers (name gin_trgm_ops)` | Needs `pg_trgm`. Add it only when prefix search on `(business_id, name)` isn't enough |
| Payments for an appointment | `payments (business_id, appointment_id)` | |
| Refunds for a payment, refund-cap sum | `refunds (business_id, payment_id)` | |
| Payment webhook (no tenant yet) | `UNIQUE (provider, provider_payment_id)` and `(provider, provider_refund_id)` | Unconditional, not partial |
| Retry or double-charge guard | `UNIQUE (business_id, idempotency_key)` on `payments` and `refunds` | Unconditional |
| Recurring: series for a customer or practitioner | `appointment_series (business_id, customer_id)` and `(business_id, practitioner_id)` | |
| Recurring: occurrences of a series | `appointments (business_id, series_id, starts_at)` | `WHERE series_id IS NOT NULL AND deleted_at IS NULL` |
| Recurring: generator doesn't recreate a date | `UNIQUE appointments (business_id, series_id, occurrence_date)` | Not partial on `deleted_at`, on purpose |
| Recurring: daily job finds series to extend | `appointment_series (materialized_through)` | Not tenant-leading, because the job runs across all tenants as the admin role |
| Audit: history of one row | `audit_log (business_id, table_name, row_pk, id)` | |
| Audit: activity feed, and by actor | `(business_id, occurred_at DESC)` and `(business_id, actor_id, occurred_at DESC)` | Not partial. The log has no `deleted_at` |

**Notes**

- **Foreign keys.** Postgres doesn't index the referencing side of an FK. Each composite FK needs an index with `(business_id, x_id)` leading, or a parent delete or a "children of X" query scans the child table. The rows above cover the ones that matter. Tables with a small row count per tenant (`services`, `practitioner_time_off`) can skip it.
- **Don't index `status`.** It has five values and is almost always combined with a time or key filter that is already indexed.
- **Write cost.** `appointments` has five indexes plus the GiST. That is acceptable for a bookings workload, which is read-heavy. Before adding another, check it against the table above.
- **Not verified.** Index choices come from the expected queries, not from `EXPLAIN` on real data. Check them once there is traffic.
