## recurring appointments: generating and editing occurrences

`materialize_series` turns the rule into appointment rows up to a date. Call it when the series is created (for example 12 weeks ahead) and from a daily job for open-ended series.

```sql
CREATE FUNCTION materialize_series(p_series_id uuid, p_through date) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s appointment_series%ROWTYPE;
  n integer;
BEGIN
  SELECT * INTO s FROM appointment_series
  WHERE id = p_series_id AND deleted_at IS NULL FOR UPDATE;   -- one generator at a time
  IF NOT FOUND THEN
    RAISE EXCEPTION 'series % not found', p_series_id;
  END IF;

  WITH hits AS (
    SELECT s.start_date + i AS d
    FROM generate_series(0, LEAST(p_through, COALESCE(s.until_date, p_through)) - s.start_date) AS i
    WHERE CASE s.frequency
      WHEN 'daily' THEN i % s.interval_count = 0
      WHEN 'weekly' THEN
        EXTRACT(dow FROM s.start_date + i)::smallint
          = ANY (COALESCE(s.weekdays, ARRAY[EXTRACT(dow FROM s.start_date)::smallint]))
        AND ((i + EXTRACT(dow FROM s.start_date)::int) / 7) % s.interval_count = 0  -- weeks since the start week
      WHEN 'monthly' THEN                                -- same day of month; months lacking it are skipped
        EXTRACT(day FROM s.start_date + i) = EXTRACT(day FROM s.start_date)
        AND ((EXTRACT(year FROM s.start_date + i) * 12 + EXTRACT(month FROM s.start_date + i)
            - EXTRACT(year FROM s.start_date)     * 12 - EXTRACT(month FROM s.start_date))::int)
            % s.interval_count = 0
    END
  ),
  numbered AS (
    SELECT d, row_number() OVER (ORDER BY d) AS nth FROM hits
  )
  INSERT INTO appointments
    (business_id, practitioner_id, service_id, customer_id, series_id, occurrence_date,
     starts_at, ends_at, price_cents, deposit_cents, currency, notes)
  SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id, s.id, d,
         (d + s.start_time) AT TIME ZONE s.timezone,
         (d + s.start_time) AT TIME ZONE s.timezone + make_interval(mins => s.duration_minutes),
         s.price_cents, s.deposit_cents, s.currency, s.notes
  FROM numbered
  WHERE s.occurrence_count IS NULL OR nth <= s.occurrence_count
  ON CONFLICT DO NOTHING;      -- already generated, or the practitioner is busy: skip, don't fail
  GET DIAGNOSTICS n = ROW_COUNT;

  UPDATE appointment_series
  SET materialized_through = GREATEST(COALESCE(materialized_through, p_through), p_through),
      updated_at = now()
  WHERE id = s.id;
  RETURN n;
END $$;
```

```sql
-- every other Tuesday at 10:00 for 10 sessions, 12 weeks generated up front
INSERT INTO appointment_series
  (business_id, practitioner_id, service_id, customer_id, frequency, interval_count, weekdays,
   start_date, start_time, timezone, occurrence_count,
   duration_minutes, price_cents, deposit_cents, currency)
SELECT $1, $2, sv.id, $4, 'weekly', 2, ARRAY[2]::smallint[],
       DATE '2027-01-05', TIME '10:00', b.timezone, 10,
       sv.duration_minutes, sv.price_cents, sv.deposit_cents, sv.currency
FROM services sv JOIN businesses b ON b.id = sv.business_id
WHERE sv.business_id = $1 AND sv.id = $3
RETURNING id;

SELECT materialize_series($series_id, DATE '2027-03-31');
```

Editing:

- **One occurrence.** Edit that appointment. Cancel it (`status = 'cancelled'`) or move it (change `starts_at`/`ends_at`). `occurrence_date` stays put, so regenerating never recreates it.
- **This and all following.** Set `until_date` on the old series to the day before, cancel its future appointments, and create a new series from the changed date. Each series keeps a single rule, so history stays accurate.
- **Whole series.** Set `until_date` (or `deleted_at`), then cancel the remaining future `pending`/`confirmed` appointments in the same transaction. Appointments are not cancelled automatically.

Things to know:

- **Conflicts are skipped silently.** `ON CONFLICT DO NOTHING` means a clash with another booking drops that one date rather than failing the batch. Compare the returned count with the expected number, or list the dates with no appointment, to tell the customer.
- **Local time, so DST-safe.** `start_time` is wall-clock time in `timezone`, so a 10:00 appointment stays at 10:00 across a clock change. A time that doesn't exist or occurs twice on a DST night is resolved by Postgres.
- **Monthly on the 29th to 31st skips short months.** Use a weekday-based rule or a day 1 to 28 if that matters.
- **Deposits and refunds are per occurrence.** Each appointment carries its own `deposit_cents` snapshot and its own `payments` rows.
- **Not covered:** "first Monday of the month" style rules, per-occurrence price overrides, and automatic re-booking when a skipped date later frees up.
