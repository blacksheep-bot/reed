## Recurring appointments

A recurring booking is a **series** (the rule) plus ordinary `appointments` rows, one per occurrence, linked by `series_id`. Occurrences are real rows so the no-double-booking constraint, payments, status and reminders all work unchanged. Each one can be moved, cancelled or deleted on its own.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  customer_id     uuid NOT NULL,
  freq            recurrence_freq NOT NULL,
  interval_count  smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays        smallint[],                 -- weekly only; 0 = Sunday, e.g. '{1,3}' = Mon + Wed
  first_date      date NOT NULL,              -- local date (business timezone) of the first occurrence
  start_time      time NOT NULL,              -- local wall-clock start, so DST shifts are handled
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  until_date      date,                       -- last possible local date (inclusive)...
  max_count       integer CHECK (max_count > 0),  -- ...or a number of occurrences; at most one of the two
  generated_through date,                     -- occurrences exist up to this local date
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  CHECK (until_date IS NULL OR max_count IS NULL),
  CHECK (until_date IS NULL OR until_date >= first_date),
  CHECK ((freq = 'weekly') = (weekdays IS NOT NULL AND cardinality(weekdays) > 0)),
  CHECK (weekdays IS NULL OR weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])
);

CREATE INDEX appointment_series_customer_idx ON appointment_series (customer_id);
```

Occurrences are created by a function. It skips dates that already have a row, including cancelled, moved or deleted ones, so running it again never brings back an occurrence someone removed. It also skips dates that clash with another booking, and returns every date with whether it was created.

```sql
-- Materialise occurrences up to a local date (call at creation, then from a daily job)
CREATE FUNCTION generate_series_occurrences(p_series uuid, p_through date)
RETURNS TABLE (occurrence_date date, created boolean) LANGUAGE plpgsql AS $$
DECLARE
  s appointment_series%ROWTYPE;
  b businesses%ROWTYPE;
  v services%ROWTYPE;
  d date;
  n integer := 0;          -- occurrences in the rule so far (counts skipped ones too)
  period integer;
  ok boolean;
  rows integer;
  st timestamptz;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'series % not found', p_series; END IF;
  SELECT * INTO b FROM businesses WHERE id = s.business_id;
  SELECT * INTO v FROM services   WHERE id = s.service_id;
  p_through := LEAST(p_through, COALESCE(s.until_date, p_through));

  FOR d IN SELECT g::date FROM generate_series(s.first_date, p_through, interval '1 day') g LOOP
    ok := CASE s.freq
      WHEN 'daily'   THEN (d - s.first_date) % s.interval_count = 0
      WHEN 'weekly'  THEN extract(dow FROM d)::smallint = ANY (s.weekdays)
                          AND (((d - extract(dow FROM d)::int) - (s.first_date - extract(dow FROM s.first_date)::int)) / 7) % s.interval_count = 0   -- weeks start on Sunday
      WHEN 'monthly' THEN extract(day FROM d) = extract(day FROM s.first_date)   -- months without that day are skipped
                          AND ((extract(year FROM d) - extract(year FROM s.first_date)) * 12
                               + extract(month FROM d) - extract(month FROM s.first_date)) % s.interval_count = 0
    END;
    CONTINUE WHEN NOT ok;
    n := n + 1;
    EXIT WHEN s.max_count IS NOT NULL AND n > s.max_count;

    st := (d + s.start_time) AT TIME ZONE b.timezone;
    INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id, starts_at, ends_at,
                              status, price_cents, deposit_cents, currency, notes, series_id, occurrence_date)
    VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id, st,
            st + make_interval(mins => s.duration_minutes),
            'confirmed', v.price_cents, v.deposit_cents, v.currency, s.notes, s.id, d)
    ON CONFLICT DO NOTHING;                  -- existing occurrence, or a clash with another booking
    GET DIAGNOSTICS rows = ROW_COUNT;
    occurrence_date := d; created := rows = 1;
    RETURN NEXT;
  END LOOP;

  UPDATE appointment_series SET generated_through = GREATEST(COALESCE(generated_through, p_through), p_through)
   WHERE id = s.id;
END $$;
```

Usage:

```sql
-- every Mon and Wed at 09:00 local for 8 weeks, generated for the next 3 months
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
                                freq, weekdays, first_date, start_time, duration_minutes, until_date)
VALUES ($1, $2, $3, $4, 'weekly', '{1,3}', '2026-12-07', '09:00', 60, '2027-01-31')
RETURNING id;

SELECT * FROM generate_series_occurrences($series_id, current_date + 90);
-- rows with created = false were already there or clash with another booking: show them to the user

-- cancel one occurrence: just cancel (or soft-delete) that appointment
UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1;

-- cancel this and all later occurrences, and stop the series
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE series_id = $1 AND starts_at >= $2 AND status IN ('pending', 'confirmed');
UPDATE appointment_series SET until_date = ($2::timestamptz AT TIME ZONE $3)::date - 1 WHERE id = $1;
```
