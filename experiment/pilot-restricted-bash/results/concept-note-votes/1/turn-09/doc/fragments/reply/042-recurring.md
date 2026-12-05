## recurring appointments

A recurring booking is an **appointment_series** (the rule) plus ordinary `appointments` rows (the occurrences), generated ahead of time. Every occurrence is a real row, so the overlap constraint, payments and the audit log work unchanged. A single occurrence can be moved or cancelled without touching the rest.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK, also unique on (`id`, `business_id`) |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | composite FK to practitioners, not null |
| service_id | uuid | composite FK to services, not null |
| customer_id | uuid | composite FK to customers, not null |
| rrule | text | RFC 5545 rule without `DTSTART`, e.g. `FREQ=WEEKLY;INTERVAL=2;BYDAY=TU` |
| starts_on | date | not null, first local date |
| start_time | time | not null, local to `businesses.timezone` |
| until_on | date | nullable, last local date; null = open-ended |
| max_occurrences | integer | nullable, check > 0; alternative to `until_on` |
| generated_through | date | not null, occurrences exist up to this local date |
| status | text | check in (`active`,`ended`), default `active` |

Check: `until_on is null or until_on >= starts_on`.

Add to **appointments**:

| Column | Type | Notes |
|---|---|---|
| series_id | uuid | nullable, composite FK (`series_id`, `business_id`) to appointment_series |
| occurrence_date | date | the local date this slot was generated for; does not change if the appointment is moved |

```sql
alter table appointments add constraint series_pair check ((series_id is null) = (occurrence_date is null));
create unique index appointments_series_occ_uq
  on appointments (series_id, occurrence_date) where series_id is not null and deleted_at is null;
```

The unique index makes generation idempotent: the job can re-run and use `on conflict do nothing`. Because `occurrence_date` is kept after a move, a moved occurrence is not regenerated.

How it works:

- **Generation:** on creation, and then in a daily job, expand the rule (in application code, with an RRULE library) from `generated_through` to a rolling horizon (say 12 weeks ahead). Each `starts_at` is the local `occurrence_date + start_time` converted with `businesses.timezone`, so the wall-clock time holds across DST. `ends_at`, `price_cents` and `deposit_cents` are snapshotted from the service at generation time, as for single bookings.
- **Conflicts:** insert occurrence by occurrence, each in its own savepoint. If the exclusion constraint rejects one, skip it and return the skipped dates to the app so the customer or staff can pick another time. A skipped date is not retried automatically.
- **Edit one occurrence:** update that appointment (time, practitioner, notes) or cancel it. The row stays linked to its series.
- **Edit this and following:** set `until_on` on the old series to the day before, cancel its future `booked` occurrences from that date, and create a new series with the new rule. History stays accurate.
- **Cancel the series:** set `status = 'ended'` and `until_on`, then cancel future `booked` occurrences. Past ones are untouched.
- **Payments:** deposits are per appointment, so each occurrence owes its own deposit. To charge one deposit for the whole series, charge it on the first occurrence only (app policy).
- **Soft delete, audit, tenancy:** `appointment_series` has `deleted_at`, the audit trigger and `business_id` like every other table. Soft-deleting a series does not cascade to its occurrences, so the app must do that.
