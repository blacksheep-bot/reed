## Indexes

Primary keys and `UNIQUE` constraints already create indexes (including `UNIQUE (business_id, id)`, the email and provider-id uniques, `appointments_series_occurrence` and the two `audit_log` indexes). The indexes below cover the main query patterns. Each leads with `business_id`, because every query is tenant-scoped by RLS, and is partial on `deleted_at IS NULL` so soft-deleted rows stay out of the hot paths.

| Query pattern | Index | Used by |
|---|---|---|
| Business calendar for a day or week | `appointments (business_id, starts_at)` | day/week view, "upcoming" lists |
| One practitioner's calendar | `appointments (business_id, practitioner_id, starts_at)` | practitioner schedule, availability search |
| Customer history | `appointments (business_id, customer_id, starts_at DESC)` | customer profile, rebooking |
| Overlap check and free slots | the `no_practitioner_overlap` GiST index | double-booking check, busy ranges |
| Reminder and no-show jobs | `appointments (starts_at) WHERE status IN ('pending','confirmed') AND deleted_at IS NULL` | cross-tenant background jobs |
| Occurrences of a series | `appointments_series_occurrence` | cancel/edit "this and following", generator |
| Series needing more occurrences | `appointment_series (materialized_through) WHERE deleted_at IS NULL` | materializing job |
| Practitioner's working hours | `practitioners_working_hours (business_id, practitioner_id, weekday)` | availability search |
| Who can perform a service | `practitioners_services (business_id, service_id, practitioner_id)` | booking page (the PK covers practitioner → services) |
| Bookable services | `services (business_id) WHERE is_active AND deleted_at IS NULL` | booking page menu |
| Payments for an appointment or customer | `payments (business_id, appointment_id)`, `payments (business_id, customer_id, created_at DESC)` | net-paid query, customer ledger |
| Stale pending payments | `payments (created_at) WHERE status = 'pending'` | expiry job |
| Refunds for a payment | `refunds (business_id, payment_id)` | refund trigger, net-paid query |
| Customer search by name | `customers USING gin (business_id, name gin_trgm_ops)` | type-ahead search |

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;  -- lets business_id sit in the GIN index

-- Replaces the plain appointments indexes from the appointments section
CREATE INDEX appointments_by_business_time ON appointments (business_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_by_practitioner_time ON appointments (business_id, practitioner_id, starts_at)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_by_customer_time ON appointments (business_id, customer_id, starts_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX appointments_reminders ON appointments (starts_at)
  WHERE status IN ('pending','confirmed') AND deleted_at IS NULL;

CREATE INDEX series_to_materialize ON appointment_series (materialized_through)
  WHERE deleted_at IS NULL;

CREATE INDEX working_hours_lookup ON practitioners_working_hours (business_id, practitioner_id, weekday)
  WHERE deleted_at IS NULL;
CREATE INDEX practitioners_services_by_service ON practitioners_services (business_id, service_id, practitioner_id)
  WHERE deleted_at IS NULL;
CREATE INDEX services_bookable ON services (business_id)
  WHERE is_active AND deleted_at IS NULL;

CREATE INDEX payments_by_appointment ON payments (business_id, appointment_id);
CREATE INDEX payments_by_customer ON payments (business_id, customer_id, created_at DESC);
CREATE INDEX payments_pending ON payments (created_at) WHERE status = 'pending';
CREATE INDEX refunds_by_payment ON refunds (business_id, payment_id);

CREATE INDEX customers_name_trgm ON customers USING gin (business_id, name gin_trgm_ops)
  WHERE deleted_at IS NULL;
```

- **Availability search** for a practitioner and day reads working hours, then the practitioner's live appointments in that window (`appointments_by_practitioner_time`), and subtracts the busy ranges. The GiST index backs the overlap check on insert.
- **Payments and refunds indexes are not partial.** Payment history and webhook idempotency must not depend on `deleted_at`.
- **Cross-tenant jobs** (`appointments_reminders`, `series_to_materialize`, `payments_pending`) don't lead with `business_id`. They run as a maintenance role that can bypass RLS, or loop per tenant after setting `app.business_id`.
- **Foreign keys aren't indexed automatically in Postgres.** The `service_id` and `practitioner_id` FKs on `appointments` rely on the indexes above for parent-side checks. Add `appointments (business_id, service_id)` only if hard deletes of services (retention purges) become slow.
- **Check before adding more.** Each index slows writes on `appointments` and `payments`. Verify with `EXPLAIN (ANALYZE, BUFFERS)` on real data and drop any index with no scans in `pg_stat_user_indexes`.
