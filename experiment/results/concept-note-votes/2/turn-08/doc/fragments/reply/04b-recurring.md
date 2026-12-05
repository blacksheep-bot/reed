## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows (the occurrences). Occurrences are materialized, so the double-booking constraint, reminders, payments and reports work on them unchanged.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id), not null |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id), not null |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), not null |
| frequency | text | check in (`daily`,`weekly`,`monthly`) |
| interval_count | integer | default 1, check > 0 (every N days/weeks/months) |
| by_weekday | smallint[] | weekly only, ISO 1–7; null means the weekday of `starts_on` |
| starts_on | date | not null, first date in the business's local calendar |
| start_time | time | local wall-clock time, not null |
| until_on | date | end date, inclusive |
| max_count | integer | alternative end, check > 0 |
| generated_through | date | occurrences exist up to this date |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id); check `until_on IS NOT NULL OR max_count IS NOT NULL` (or cap by a horizon, see below) |

Changes to `appointments`:

```sql
ALTER TABLE appointments
  ADD COLUMN series_id bigint,
  ADD COLUMN occurrence_date date,            -- the date the rule produced, kept even if rescheduled
  ADD COLUMN is_exception boolean NOT NULL DEFAULT false,  -- edited individually, skip on series updates
  ADD FOREIGN KEY (business_id, series_id) REFERENCES appointment_series (business_id, id),
  ADD CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

CREATE UNIQUE INDEX appointments_series_occurrence
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;  -- makes generation idempotent
```

How it behaves:

- **Creating:** insert the series, then insert one appointment per occurrence up to a horizon (for example 12 months, or `until_on`). A nightly job extends `generated_through` for open-ended series using `INSERT ... ON CONFLICT DO NOTHING` on the unique index above.
- **DST-safe:** each occurrence is `(occurrence_date + start_time) AT TIME ZONE businesses.timezone`, so 09:00 stays 09:00 across clock changes. `ends_at` adds the service duration and `price_cents` is snapshotted per occurrence.
- **Conflicts:** the exclusion constraint rejects any occurrence that overlaps another booking. Insert each occurrence in its own savepoint, skip the ones that fail, and return the skipped dates to the user instead of failing the whole series.
- **One occurrence:** cancel or reschedule it directly and set `is_exception = true`. Its `occurrence_date` stays, so the generator doesn't recreate it.
- **This and following:** end the old series (`until_on` = day before), soft-delete or cancel future non-exception `booked` occurrences, and create a new series from that date.
- **Whole series:** set `deleted_at` on the series and cancel its future `booked` occurrences. Past occurrences are untouched.
- **Payments:** a deposit attaches to an occurrence (or only the first one) via `appointment_id` as before. The series has no money of its own.
- **Tenant isolation, soft deletes and audit:** the series table has `business_id`, RLS, `deleted_at` and the audit trigger like every other table.
