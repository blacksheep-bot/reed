## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows (the occurrences). Occurrences are materialized ahead of time, so the double-booking constraint, payments, reminders and reporting all keep working unchanged. Editing one occurrence never touches the rule.

```sql
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  -- the rule, in the business's wall-clock time (so 9:00 stays 9:00 across DST)
  timezone         text NOT NULL,                       -- snapshot of businesses.timezone
  start_date       date NOT NULL,                       -- first occurrence
  start_time       time NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  frequency        text NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  interval_count   integer NOT NULL DEFAULT 1 CHECK (interval_count > 0),   -- every N days/weeks/months
  weekdays         smallint[],                          -- weekly only; 0 = Sunday. NULL = weekday of start_date
  until_date       date,                                -- end condition: a date,
  max_occurrences  integer CHECK (max_occurrences > 0), -- or a count (not both)
  -- snapshots copied onto each occurrence
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  deposit_cents    integer NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  currency         char(3) NOT NULL,
  notes            text,
  generated_through date,                               -- occurrences exist up to this local date
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','cancelled')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (until_date IS NULL OR max_occurrences IS NULL),
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly' AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  CHECK (deposit_cents <= price_cents),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX ON appointment_series (business_id, status) WHERE deleted_at IS NULL;

ALTER TABLE appointments
  ADD COLUMN series_id      uuid,
  ADD COLUMN occurrence_date date,                      -- the rule's local date for this slot; never changes
  ADD CONSTRAINT appointments_series_fk
    FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  ADD CONSTRAINT appointments_series_pair
    CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- one row per rule slot, so regenerating is idempotent (INSERT ... ON CONFLICT DO NOTHING)
CREATE UNIQUE INDEX appointments_series_slot ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL;
```

How it works:

- **Create:** insert the series, then generate occurrences from `start_date` up to a horizon (say 90 days, or `until_date` / `max_occurrences` if sooner) in one transaction. Compute each `starts_at` as `(date + start_time) AT TIME ZONE timezone`, so DST is handled. Set `generated_through`.
- **Conflicts:** each occurrence is a normal row, so the exclusion constraint applies. Insert each one separately (savepoint or `ON CONFLICT DO NOTHING`) and report the dates that collided, so the customer can skip or move them. Don't fail the whole series for one clash.
- **Keep it rolling:** a nightly job extends `generated_through` for active open-ended series. `appointments_series_slot` makes this safe to rerun.
- **Change one occurrence:** update that appointment (move it, cancel it, add notes). `occurrence_date` stays put, so regeneration won't recreate a slot you moved or cancelled.
- **Change "this and following":** set `until_date` on the old series to the day before, cancel its future untouched occurrences, and create a new series from that date. History stays accurate.
- **Cancel the series:** set `status = 'cancelled'` and cancel future occurrences (`starts_at > now()`, status `pending` or `confirmed`) in the same transaction. Past ones are left alone.
- **Payments:** deposits attach to individual occurrences, unchanged. Whether a series needs one deposit up front or one per occurrence is a policy decision for the app.
