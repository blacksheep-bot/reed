## Recurring appointments

A recurring booking is an `appointment_series` (the rule) plus ordinary `appointments` rows, one per occurrence, linked by `series_id`. Occurrences are real rows so the double-booking constraint, payments, reminders and reporting all work unchanged. A generator job creates occurrences up to a horizon (for example 90 days ahead) and tops it up daily.

```sql
CREATE TABLE appointment_series (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid     NOT NULL,
    practitioner_id  uuid     NOT NULL,
    service_id       uuid     NOT NULL,
    customer_id      uuid     NOT NULL,
    frequency        text     NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
    interval_count   smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
    weekdays         smallint[]                                               -- weekly only; 0 = Sunday
                     CHECK (weekdays IS NULL OR weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),
    day_of_month     smallint CHECK (day_of_month BETWEEN 1 AND 31),          -- monthly only
    start_date       date     NOT NULL,          -- local date of the first occurrence
    start_time       time     NOT NULL,          -- local wall-clock time, in businesses.timezone
    duration_minutes integer  NOT NULL CHECK (duration_minutes > 0),
    until_date       date,                       -- end condition: a date, a count, or neither
    max_occurrences  integer  CHECK (max_occurrences > 0),
    generated_through date,                      -- generator high-water mark (local date)
    notes            text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,                -- ended / cancelled series
    CHECK (until_date IS NULL OR max_occurrences IS NULL),
    CHECK (until_date IS NULL OR until_date >= start_date),
    CHECK (frequency = 'weekly' OR weekdays IS NULL),
    CHECK (frequency = 'monthly' OR day_of_month IS NULL),
    UNIQUE (business_id, id),
    FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
    FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
    FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX ON appointment_series (business_id, customer_id);
CREATE INDEX ON appointment_series (generated_through) WHERE deleted_at IS NULL;

-- Link occurrences to their series
ALTER TABLE appointments
    ADD COLUMN series_id       uuid,
    ADD COLUMN occurrence_date date,   -- the local date the rule generated; never changes, even if the appointment is moved
    ADD CONSTRAINT appointments_series_fk
        FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
    ADD CONSTRAINT appointments_series_pair
        CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence date: makes the generator idempotent and remembers exceptions
CREATE UNIQUE INDEX appointments_series_occurrence
    ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;
```

How it behaves:

- **Generating.** For each live series, compute the local dates from the rule between `generated_through` and the horizon. Convert `date + start_time` to `timestamptz` using `businesses.timezone` (so 09:00 stays 09:00 across DST). Insert with `ends_at = starts_at + duration`, and snapshot price and currency from the service. Then advance `generated_through`. Run it in a transaction per series. The unique index on `(series_id, occurrence_date)` means a re-run never duplicates.
- **Editing or cancelling one occurrence.** Update or cancel that appointment row. The row stays, so the generator won't recreate it. Moving it changes `starts_at` but not `occurrence_date`.
- **Editing "this and all future".** Set `until_date` on the old series to the day before, and create a new series from that date. Delete (soft) or update the future live occurrences of the old series in the same transaction.
- **Ending a series.** Set `deleted_at` on the series and cancel its future `pending` or `confirmed` occurrences. Past ones stay as history.
- **Conflicts.** The exclusion constraint still applies per occurrence. If one date clashes with another booking, that insert fails. Wrap each insert in a savepoint, skip the date, and report it back to the user. Don't use `ON CONFLICT DO NOTHING` here, because it hides the clash silently.
- **Monthly on day 29 to 31.** Months without that day need a rule. Pick one (clamp to the last day, or skip) and apply it in the generator.
- **Occurrence count.** With `max_occurrences`, the generator counts existing occurrences for the series, including cancelled ones, before creating more.
- **Payments.** Deposits attach to individual occurrences like any other appointment. Charging a series up front would need a separate design.
