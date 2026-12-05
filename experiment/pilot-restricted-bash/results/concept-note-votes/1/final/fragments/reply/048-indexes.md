## indexes

Primary keys, the `unique (id, business_id)` FK targets and the uniques already listed (partial on `deleted_at is null`) are given. The indexes below serve the main query patterns. `business_id` comes first so tenant filtering is cheap, and hot-path indexes are partial on `deleted_at is null`. Postgres does not index FK columns automatically, so the child-side FK lookups are covered explicitly.

| Query pattern | Index |
|---|---|
| Calendar: a business's appointments in a date range | `appointments (business_id, starts_at) where deleted_at is null` |
| One practitioner's day or week (staff view, availability check) | `appointments (business_id, practitioner_id, starts_at) where deleted_at is null and status = 'booked'` |
| Customer history and upcoming bookings | `appointments (business_id, customer_id, starts_at desc) where deleted_at is null` |
| Double-booking guard | the `no_practitioner_overlap` GiST exclusion constraint, which also serves overlap lookups for that practitioner |
| Expand or repair a series, find its occurrences | `appointments_series_occ_uq (series_id, occurrence_date)`, already defined |
| Daily job: series needing more occurrences | `appointment_series (generated_through) where status = 'active' and deleted_at is null` |
| Weekly availability for a practitioner | `practitioner_working_hours (business_id, practitioner_id, weekday) where deleted_at is null` |
| Who can perform a service (booking flow) | `practitioner_services (business_id, service_id) where deleted_at is null`. The pair unique index covers the practitioner side |
| Service menu | `services (business_id) where deleted_at is null and is_active` |
| Customer search | email: the per-business unique. Phone: `customers (business_id, phone)`. Name: a `pg_trgm` GIN index on `name`, only if prefix or fuzzy search is needed |
| Payments for an appointment | `payments (business_id, appointment_id)` |
| Refunds against a charge (refund cap check) | `payments (refund_of_id) where refund_of_id is not null` |
| Customer payment history | `payments (business_id, customer_id, created_at desc)` |
| Reconcile or retry pending payments | `payments (created_at) where status = 'pending'` |
| Webhook lookup by processor id | `payments_provider_id_uq`, already defined |
| Purge job: rows soft-deleted past retention | `(deleted_at) where deleted_at is not null` on each table. Small, since it only holds deleted rows |
| Audit history for a row, or by actor | `audit_log_row_idx` and `audit_log_actor_idx`, already defined, per partition |

```sql
create index appointments_cal_idx   on appointments (business_id, starts_at) where deleted_at is null;
create index appointments_prac_idx  on appointments (business_id, practitioner_id, starts_at)
  where deleted_at is null and status = 'booked';
create index appointments_cust_idx  on appointments (business_id, customer_id, starts_at desc) where deleted_at is null;
create index series_due_idx         on appointment_series (generated_through)
  where status = 'active' and deleted_at is null;
create index payments_appt_idx      on payments (business_id, appointment_id);
create index payments_cust_idx      on payments (business_id, customer_id, created_at desc);
create index payments_refund_of_idx on payments (refund_of_id) where refund_of_id is not null;
create index payments_pending_idx   on payments (created_at) where status = 'pending';
```

Notes:

- `appointments` takes most reads and writes. The three appointment indexes overlap on purpose, since each serves a different screen. Drop one if `pg_stat_user_indexes` shows it unused.
- Index `service_id` on `appointments` only if you report by service. It is not on a hot path here.
- `payments` and `audit_log` are write-heavy, so they get only the indexes above.
- Partial indexes on `deleted_at is null` are used only when the query repeats that predicate, which the `live_*` views do.
