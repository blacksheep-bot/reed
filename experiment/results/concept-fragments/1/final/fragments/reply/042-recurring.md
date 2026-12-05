## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows, one per occurrence, generated ahead of time. Because every occurrence is a real row, the double-booking constraint, payments, reminders and per-visit edits all work unchanged.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id          uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  practitioner_id      uuid NOT NULL,
  service_id           uuid NOT NULL,
  customer_id          uuid NOT NULL,
  frequency            recurrence_freq NOT NULL,
  interval_n           integer NOT NULL DEFAULT 1 CHECK (interval_n > 0),  -- every N days/weeks/months
  weekdays             smallint[],                   -- weekly only, 0 = Sunday; NULL = weekday of start_date
  start_date           date NOT NULL,                -- first occurrence, local date
  start_time           time NOT NULL,                -- local to timezone, so DST shifts are handled
  timezone             text NOT NULL,                -- copied from businesses.timezone at creation
  duration_minutes     integer NOT NULL CHECK (duration_minutes > 0),
  until_date           date,                         -- last possible date, inclusive
  occurrence_count     integer CHECK (occurrence_count > 0),
  price_cents          integer NOT NULL CHECK (price_cents >= 0),  -- per occurrence
  currency             char(3) NOT NULL,
  notes                text,
  materialized_through date,                         -- occurrences exist up to this date
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz,
  CHECK (until_date IS NULL OR occurrence_count IS NULL),   -- one end condition, or neither (open-ended)
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly' AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

-- Dates that could not be booked because the practitioner was already busy
CREATE TABLE series_conflicts (
  series_id       uuid NOT NULL,
  business_id     uuid NOT NULL,
  occurrence_date date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (series_id, occurrence_date),
  FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id) ON DELETE CASCADE
);

ALTER TABLE appointments
  ADD COLUMN series_id       uuid,
  ADD COLUMN occurrence_date date,                   -- the rule's local date, kept even if the visit is moved
  ADD FOREIGN KEY (business_id, series_id) REFERENCES appointment_series(business_id, id),
  ADD CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence, so regenerating is idempotent and a cancelled visit is not recreated
CREATE UNIQUE INDEX appointments_series_occurrence_idx
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;

CREATE INDEX appointment_series_open_idx ON appointment_series (materialized_through)
  WHERE deleted_at IS NULL;

-- Create occurrences up to p_through (inclusive). Returns how many were booked.
CREATE FUNCTION materialize_series(p_series uuid, p_through date) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s       appointment_series%ROWTYPE;
  d       date;
  from_d  date;
  last_d  date;
  made    integer := 0;
  n       integer;
  hit     boolean;
  st      timestamptz;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  from_d := GREATEST(s.start_date, COALESCE(s.materialized_through + 1, s.start_date));
  last_d := LEAST(p_through, COALESCE(s.until_date, p_through));

  -- occurrences generated so far (booked or skipped), for the count limit
  SELECT (SELECT count(*) FROM appointments     WHERE series_id = s.id)
       + (SELECT count(*) FROM series_conflicts WHERE series_id = s.id) INTO n;

  FOR d IN SELECT g::date FROM generate_series(from_d, last_d, interval '1 day') g LOOP
    EXIT WHEN s.occurrence_count IS NOT NULL AND n >= s.occurrence_count;

    hit := CASE s.frequency
      WHEN 'daily'   THEN (d - s.start_date) % s.interval_n = 0
      WHEN 'weekly'  THEN ((d - date_trunc('week', s.start_date)::date) / 7) % s.interval_n = 0
                          AND extract(dow FROM d)::smallint
                              = ANY (COALESCE(s.weekdays, ARRAY[extract(dow FROM s.start_date)::smallint]))
      WHEN 'monthly' THEN extract(day FROM d) = extract(day FROM s.start_date)   -- day 31 skips short months
                          AND ((extract(year FROM d) - extract(year FROM s.start_date)) * 12
                               + extract(month FROM d) - extract(month FROM s.start_date)) % s.interval_n = 0
    END CASE;
    CONTINUE WHEN NOT hit;

    n := n + 1;
    st := (d + s.start_time) AT TIME ZONE s.timezone;
    BEGIN
      INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                                starts_at, ends_at, price_cents, currency, notes, series_id, occurrence_date)
      VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id,
              st, st + make_interval(mins => s.duration_minutes),
              s.price_cents, s.currency, s.notes, s.id, d);
      made := made + 1;
    EXCEPTION WHEN exclusion_violation THEN        -- practitioner already busy: record and move on
      INSERT INTO series_conflicts (series_id, business_id, occurrence_date)
      VALUES (s.id, s.business_id, d) ON CONFLICT DO NOTHING;
    END;
  END LOOP;

  UPDATE appointment_series SET materialized_through = last_d, updated_at = now() WHERE id = s.id;
  RETURN made;
END $$;
```

Usage:

```sql
-- Book "every Tuesday and Thursday at 09:00 for 10 sessions", generated 90 days ahead
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id, frequency, weekdays,
  start_date, start_time, timezone, duration_minutes, occurrence_count, price_cents, currency)
SELECT $1, $2, sv.id, $4, 'weekly', '{2,4}', DATE '2026-12-08', TIME '09:00', b.timezone,
       sv.duration_minutes, 10, sv.price_cents, sv.currency
FROM services sv JOIN businesses b ON b.id = sv.business_id
WHERE sv.business_id = $1 AND sv.id = $3
RETURNING id;

SELECT materialize_series(:series_id, current_date + 90);

-- Nightly job: extend every open series
SELECT materialize_series(id, current_date + 90)
FROM appointment_series
WHERE deleted_at IS NULL
  AND (until_date IS NULL OR until_date > materialized_through OR materialized_through IS NULL)
  AND COALESCE(materialized_through, start_date - 1) < current_date + 90;

-- Change or cancel ONE visit: edit or cancel that appointments row as usual.
-- Cancel the whole series from now on:
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
WHERE series_id = :series_id AND starts_at > now() AND status IN ('pending', 'confirmed');
UPDATE appointment_series SET until_date = current_date WHERE id = :series_id;
```

How edits work:

1. **One visit:** change that row. `occurrence_date` keeps the original date, so the generator won't recreate it.
2. **This and all following:** set `until_date` on the old series to the day before, cancel its future rows, and create a new series from the change date.
3. **Conflicts:** a clashing date is skipped and listed in `series_conflicts`. Show these to staff to reschedule by hand.
4. **Local times:** generated from local time and the business time zone, so a 09:00 slot stays at 09:00 across DST changes.
5. **Deposits:** payments attach to individual occurrences, since each is a real appointment. Whether to charge once or per visit is app logic.
