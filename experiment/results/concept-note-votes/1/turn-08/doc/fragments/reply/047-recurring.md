## Recurring appointments

A recurring booking is a **series** (the rule) plus real `appointments` rows (the occurrences). Occurrences are materialised, so the exclusion constraint, payments, status and notes all work per visit with no special cases. A background job creates occurrences up to a rolling horizon (e.g. 6 months ahead).

**appointment_series**

| column | type | notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL | |
| practitioner_id, service_id, customer_id | uuid NOT NULL | composite FKs with `business_id`, as on `appointments` |
| frequency | text NOT NULL | CHECK in (`daily`,`weekly`,`monthly`) |
| interval_count | integer NOT NULL | default 1, CHECK > 0; "every 2 weeks" = `weekly`, 2 |
| by_weekday | smallint[] | weekly only, values 0–6; null = weekday of `first_date` |
| by_month_day | smallint | monthly only, 1–31; a short month uses its last day |
| first_date | date NOT NULL | local date in the business timezone |
| start_time | time NOT NULL | local wall-clock time, so it stays correct across DST |
| duration_minutes, buffer_minutes | integer NOT NULL | snapshot, as on appointments |
| price_cents, currency | integer, char(3) NOT NULL | snapshot copied to each occurrence |
| until_date | date | end of the series |
| max_occurrences | integer | CHECK > 0; at most one of `until_date` and `max_occurrences`, both null = open-ended |
| generated_through | date NOT NULL | the job has created occurrences up to here |
| status | text NOT NULL | CHECK in (`active`,`ended`,`cancelled`); default `active` |
| created_at, updated_at | timestamptz NOT NULL | |

**appointments**: add two columns

| column | type | notes |
|---|---|---|
| series_id | uuid | composite FK (business_id, series_id) → appointment_series; null for one-off bookings |
| occurrence_date | date | the date the rule produced, kept even if this visit is moved |
| | | partial unique index on `(series_id, occurrence_date)` WHERE `deleted_at IS NULL`, so the job can't create a visit twice |

**appointment_series_conflicts** (dates the job could not book)

| column | type | notes |
|---|---|---|
| series_id, business_id | uuid NOT NULL | composite FK |
| occurrence_date | date NOT NULL | PRIMARY KEY (series_id, occurrence_date) |
| reason | text NOT NULL | `overlap` or `time_off` |
| created_at | timestamptz NOT NULL | |

Generation, per series, in one transaction:

```sql
-- for each date the rule yields in (generated_through, horizon]:
INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                          starts_at, ends_at, price_cents, currency,
                          series_id, occurrence_date)
VALUES (...)  -- starts_at = (date + start_time) AT TIME ZONE businesses.timezone
ON CONFLICT DO NOTHING;  -- also skips exclusion-constraint overlaps
-- then record any date that produced no row in appointment_series_conflicts
-- and UPDATE appointment_series SET generated_through = horizon.
```

Editing and cancelling:

- **One visit:** edit or cancel that `appointments` row. `occurrence_date` stays, so the job never recreates it.
- **This and following:** set `until_date` on the old series to the day before, soft-delete or cancel its later occurrences, and create a new series from the change date. Past visits stay on the old series.
- **Whole series:** `status = 'cancelled'`, then cancel all future occurrences in the same transaction. Past visits are untouched.
- **Changing the time of day or practitioner** is also "this and following", since the snapshot columns must match what was booked.
- **Payments and deposits** attach to each occurrence. Whether a series takes one deposit or one per visit is a policy choice; the ledger supports either.
- **Soft delete and audit** apply to both new tables like any other (`deleted_at`, `deleted_by`, audit trigger).
- **Working hours and time off:** the job checks them for each date and records a conflict instead of booking outside availability.
- **Indexes:** `(business_id, status, generated_through)` on the series for the job, `(series_id, starts_at)` on appointments.
