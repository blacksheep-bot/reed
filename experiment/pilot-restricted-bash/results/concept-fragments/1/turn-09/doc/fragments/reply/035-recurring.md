## Recurring appointments

A recurrence is a rule row in `appointment_series`. Its occurrences are materialised as ordinary `appointments` rows (linked by `series_id`), so the double-booking constraint, payments, reminders and audit all work per occurrence with no special cases. Occurrences are generated up to a rolling horizon (for example 90 days ahead) by `materialize_series`, which a nightly job can re-run.

```sql
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  start_date       date NOT NULL,                 -- first occurrence, local date
  start_time       time NOT NULL,                 -- local to businesses.timezone (DST-safe)
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),  -- snapshot
  freq             text NOT NULL CHECK (freq IN ('daily','weekly','monthly')),
  interval_count   integer NOT NULL DEFAULT 1 CHECK (interval_count >= 1),  -- every N days/weeks/months
  by_weekday       smallint[],                    -- weekly only, 0 = Sunday; NULL = weekday of start_date
  until_date       date,                          -- inclusive end
  occurrence_count integer CHECK (occurrence_count > 0),
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (until_date IS NOT NULL OR occurrence_count IS NOT NULL),   -- never open-ended
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (by_weekday IS NULL OR (freq = 'weekly' AND by_weekday <@ ARRAY[0,1,2,3,4,5,6]::smallint[]
                                AND cardinality(by_weekday) > 0)),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);
CREATE INDEX appointment_series_customer_idx ON appointment_series (customer_id) WHERE deleted_at IS NULL;
```

`appointments` gains `series_id` and `original_starts_at` (see the appointments section). Generation is idempotent: it can be re-run at any time and only creates occurrences that don't exist yet.

```sql
CREATE FUNCTION materialize_series(p_series uuid, p_through date) RETURNS integer AS $$
DECLARE
  s  appointment_series%ROWTYPE;
  tz text;
  n  integer;
BEGIN
  SELECT * INTO s FROM appointment_series WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'series % not found', p_series; END IF;
  SELECT timezone INTO tz FROM businesses WHERE id = s.business_id;

  WITH matched AS (
    SELECT day, row_number() OVER (ORDER BY day) AS rn
    FROM (SELECT d::date AS day
          FROM generate_series(s.start_date::timestamp,
                               LEAST(s.until_date, p_through)::timestamp,   -- LEAST ignores NULL
                               interval '1 day') d) days
    WHERE CASE s.freq
      WHEN 'daily'   THEN (day - s.start_date) % s.interval_count = 0
      WHEN 'weekly'  THEN ((date_trunc('week', day)::date - date_trunc('week', s.start_date)::date) / 7)
                            % s.interval_count = 0
                          AND extract(dow FROM day)::smallint
                              = ANY (COALESCE(s.by_weekday, ARRAY[extract(dow FROM s.start_date)::smallint]))
      WHEN 'monthly' THEN extract(day FROM day) = extract(day FROM s.start_date)
                          AND ((extract(year FROM day) * 12 + extract(month FROM day))
                             - (extract(year FROM s.start_date) * 12 + extract(month FROM s.start_date)))
                              % s.interval_count = 0
    END
  )
  INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                            starts_at, ends_at, price_cents, deposit_cents, currency,
                            notes, series_id, original_starts_at)
  SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id,
         (m.day + s.start_time) AT TIME ZONE tz,
         (m.day + s.start_time) AT TIME ZONE tz + make_interval(mins => s.duration_minutes),
         v.price_cents, v.deposit_cents, v.currency,
         s.notes, s.id, (m.day + s.start_time) AT TIME ZONE tz
  FROM matched m
  JOIN services v ON v.id = s.service_id
  WHERE s.occurrence_count IS NULL OR m.rn <= s.occurrence_count
  ON CONFLICT DO NOTHING;      -- already generated, or the slot is taken (see below)

  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$ LANGUAGE plpgsql;
```

Usage:

```sql
-- weekly on Tuesday and Thursday for 10 sessions
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
                                start_date, start_time, duration_minutes, freq, by_weekday, occurrence_count)
VALUES ($1, $2, $3, $4, '2027-01-05', '09:30', 45, 'weekly', '{2,4}', 10);

SELECT materialize_series($series_id, current_date + 90);   -- returns how many rows were created

-- edit or cancel ONE occurrence: just update that appointment (original_starts_at keeps its identity)
UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1 AND business_id = $2;

-- end the series from a date: stop generation and cancel the future occurrences
UPDATE appointment_series SET until_date = $from - 1, occurrence_count = NULL WHERE id = $1;
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE series_id = $1 AND starts_at >= $from::timestamptz AND status IN ('pending','confirmed');
```

Occurrences that collide with an existing booking are skipped, not forced. To list them, compare the rule's expected dates with the rows that exist, or have the app pre-check availability before creating the series.
