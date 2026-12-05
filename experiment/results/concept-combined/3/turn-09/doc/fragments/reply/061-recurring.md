## Recurring appointments

A recurring booking is one `appointment_series` row (the rule) plus real `appointments` rows for each occurrence, created ahead of time. Because every occurrence is an ordinary appointment, the double-booking constraint, payments, refunds, soft deletes and the audit log all work on them unchanged.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| frequency | text | NOT NULL, CHECK in (`daily`,`weekly`,`monthly`) |
| interval_count | integer | NOT NULL, default 1, CHECK > 0 (every N days, weeks or months) |
| by_weekday | smallint[] | weekly only, values 0–6 (same numbering as `practitioner_working_hours.weekday`). NULL means the weekday of `start_date` |
| start_date | date | NOT NULL, first occurrence, in the business time zone |
| start_time | time | NOT NULL, local wall-clock time |
| timezone | text | NOT NULL, IANA name copied from the business when the series is created |
| duration_minutes | integer | NOT NULL, CHECK > 0, snapshot from the service |
| price_cents | integer | NOT NULL, CHECK >= 0, snapshot, copied to each occurrence |
| deposit_cents | integer | NOT NULL, default 0, snapshot, copied to each occurrence |
| until_date | date | last possible date, optional |
| occurrence_count | integer | optional, CHECK > 0. At least one of `until_date` and `occurrence_count` is required, so no series is open-ended (CHECK) |
| exdates | date[] | NOT NULL, default `'{}'`, local dates removed from the series and never regenerated |
| materialized_through | date | NOT NULL, last date the generator has covered |
| notes | text | |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id), the target of the appointments composite FK |

**Changes to `appointments`**

| New column | Type | Notes |
|---|---|---|
| series_id | uuid | composite FK (business_id, series_id), NULL for one-off bookings. Do not use composite `SET NULL` (see Tenant scoping) |
| occurrence_date | date | local date this row was generated for. Never changes, even if the appointment is moved |
| is_exception | boolean | NOT NULL, default false. True once this occurrence was edited on its own (time, practitioner, notes) |

```sql
CREATE UNIQUE INDEX appointments_one_per_occurrence
  ON appointments (business_id, series_id, occurrence_date)
  WHERE series_id IS NOT NULL;           -- not partial on deleted_at, see below

ALTER TABLE appointments ADD CONSTRAINT series_needs_date
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL));
```

The unique index counts cancelled and soft-deleted rows too. That is what stops the generator from re-creating an occurrence someone cancelled or deleted.

**Generating occurrences.** A job (and the booking request itself) expands the rule into dates in the series `timezone`, then converts each local date and `start_time` to `timestamptz`. Doing it this way keeps a 10:00 appointment at 10:00 across a DST change. Don't add 7 days to a `timestamptz`. The job:

- generates up to a horizon, for example 12 months ahead, and sets `materialized_through`. A daily job extends it, so the table never holds years of future rows;
- skips dates in `exdates` and dates that already have an appointment;
- inserts each occurrence inside a savepoint. If the exclusion constraint rejects one (the practitioner is busy or on time off), that date is skipped and reported back to the app instead of failing the whole series. At booking time the app should show the user which dates conflict before saving;
- stops at `until_date` or when `occurrence_count` occurrences have been generated, counting skipped dates.

**Editing and cancelling**

| Action | What happens |
|---|---|
| Cancel one occurrence | `status = 'cancelled'` on that appointment. It stays in place, so it isn't regenerated |
| Edit one occurrence | update that appointment and set `is_exception = true` |
| Cancel this and all later | set `until_date` on the series to the day before, and cancel the later future occurrences that are not `completed` |
| Edit this and all later | end the old series as above and create a new series from that date. Past occurrences keep pointing at the old rule, so history stays right |
| Delete the whole series | soft-delete the series and the future occurrences that are still `pending` or `confirmed`. Past ones are kept |

Occurrences that are `completed`, or that have a succeeded payment, are never rewritten by a series edit. Deposits and refunds are per occurrence, because each is its own appointment.

Indexes: `appointment_series (business_id, customer_id)` and `(business_id, practitioner_id)`, both `WHERE deleted_at IS NULL`; `appointments (business_id, series_id, starts_at)` `WHERE series_id IS NOT NULL AND deleted_at IS NULL`; and one on `appointment_series (materialized_through)` for the generator job, `WHERE deleted_at IS NULL`.
