## Indexes

Primary keys, `UNIQUE` constraints and the partial unique indexes (slug, practitioner email, customer email) already exist above. This section maps the main query patterns to indexes. Every tenant query starts with `business_id`, and most only want live rows, so the new indexes are partial on `deleted_at IS NULL`.

| Query pattern | Index | Defined |
|---|---|---|
| Calendar view: a business's appointments in a date range | `appointments (business_id, starts_at)` | above |
| One practitioner's day or week | `appointments (practitioner_id, starts_at)` | above |
| Availability check and double-booking | GiST index behind the `EXCLUDE` constraint (`practitioner_id`, `tstzrange`) | automatic |
| A customer's history, newest first | `appointments (customer_id, starts_at DESC)` | above |
| Working hours for a practitioner on a weekday | `practitioner_working_hours (business_id, practitioner_id, weekday)` | above |
| Which practitioners offer a service | `practitioner_services (service_id, practitioner_id)` | new |
| Booking page: active services and bookable practitioners | partial indexes on `services` and `practitioners` | new |
| Customer lookup by phone | `customers (business_id, phone)` | new |
| Customer search by name | trigram index on `customers (name)` | new, optional |
| Reminders: upcoming confirmed appointments | `appointments (starts_at)` where `status = 'confirmed'` | new |
| Filter by status within a business | `appointments (business_id, status, starts_at)` | new |
| Appointments for a service (reports, FK checks) | `appointments (service_id)` | new |
| Series generator: series that need topping up | `appointment_series (generated_through)` | above |
| Occurrences of a series | unique index on `(series_id, occurrence_date)` | above |
| Payments for an appointment, refunds for a payment | `payments (appointment_id)`, `refunds (payment_id)` | above |
| Stale `pending` payments cleanup job | `payments (created_at)` where `status = 'pending'` | new |
| Webhook lookup by provider reference | `UNIQUE (provider, provider_ref)` | automatic |
| Audit history of a row, or of a tenant | `audit_log (table_name, row_id, ...)`, `(business_id, occurred_at DESC)` | above |

```sql
-- Reverse of the primary key: "who can do this service?"
CREATE INDEX ON practitioner_services (service_id, practitioner_id) WHERE deleted_at IS NULL;

-- Booking page
CREATE INDEX ON services (business_id) WHERE active AND deleted_at IS NULL;
CREATE INDEX ON practitioners (business_id) WHERE is_bookable AND active AND deleted_at IS NULL;

-- Customer lookup
CREATE INDEX ON customers (business_id, phone) WHERE phone IS NOT NULL AND deleted_at IS NULL;
-- Optional fuzzy name search (needs CREATE EXTENSION pg_trgm):
CREATE INDEX customers_name_trgm ON customers USING gin (name gin_trgm_ops) WHERE deleted_at IS NULL;

-- Appointments
CREATE INDEX ON appointments (starts_at) WHERE status = 'confirmed' AND deleted_at IS NULL;  -- reminder job
CREATE INDEX ON appointments (business_id, status, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (service_id);

-- Payments
CREATE INDEX ON payments (created_at) WHERE status = 'pending' AND deleted_at IS NULL;
```

Notes:

- **Availability** is answered from three sources: working hours (the weekday index), existing appointments for the practitioner in the window (the exclusion constraint's GiST index), and `practitioner_services`. The `(practitioner_id, starts_at)` btree is still worth keeping for ordered range scans.
- **Foreign keys are not indexed automatically in Postgres.** Most child FKs are covered by the indexes above. `appointments (service_id)` is added so that service updates and deletes do not scan the table.
- **Keep the set small.** Each index slows writes on the busiest table. If the status index isn't used by a real query, drop it. Check `pg_stat_user_indexes` after launch.
- **Reads must still filter `deleted_at IS NULL`**, or the partial indexes won't be used.
