## Recurring appointments

A recurring booking is an `appointment_series` row (the rule, defined above) plus ordinary `appointments` rows, one per date. Because each occurrence is a real appointment, the double-booking constraint, payments, status and audit log all work on it unchanged. Cancelling or moving one visit is just an edit to that row.

Rules: `daily`, `weekly` (optionally on several `weekdays`) or `monthly` (same day of month; months without that day, such as the 31st, are skipped), every `interval_count` periods. The series ends at `ends_on`, or never if that is NULL. For "10 times", the app works out the end date.

Times are stored as local `start_date` and `start_time` and converted with the business's timezone for each date, so a 09:00 visit stays at 09:00 across DST changes.

```sql
-- Create any missing occurrences up to p_through. Returns how many were created.
-- Safe to re-run. A date whose slot is taken (or that already has a row, even a
-- cancelled or deleted one) is skipped, not overwritten.
CREATE FUNCTION generate_occurrences(p_series uuid, p_through date) RETURNS integer AS $$
DECLARE
  s       appointment_series;
  tz      text;
  d       date;
  from_d  date;
  to_d    date;
  created integer := 0;
  made    integer;
BEGIN
  SELECT * INTO s FROM appointment_series
    WHERE id = p_series AND deleted_at IS NULL FOR UPDATE;   -- one generator at a time
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT timezone INTO tz FROM businesses WHERE id = s.business_id;
  from_d := GREATEST(s.start_date, COALESCE(s.generated_through + 1, s.start_date));
  to_d   := LEAST(p_through, COALESCE(s.ends_on, p_through));

  FOR d IN SELECT g::date FROM generate_series(from_d, to_d, interval '1 day') g LOOP
    IF CASE s.frequency
         WHEN 'daily' THEN
           (d - s.start_date) % s.interval_count = 0
         WHEN 'weekly' THEN
           extract(dow FROM d)::int = ANY (COALESCE(s.weekdays, ARRAY[extract(dow FROM s.start_date)::smallint]))
           AND ((((d - extract(dow FROM d)::int) - (s.start_date - extract(dow FROM s.start_date)::int)) / 7)
                % s.interval_count) = 0
         WHEN 'monthly' THEN
           extract(day FROM d) = extract(day FROM s.start_date)
           AND ((extract(year FROM d) * 12 + extract(month FROM d))
              - (extract(year FROM s.start_date) * 12 + extract(month FROM s.start_date)))::int
               % s.interval_count = 0
       END
    THEN
      INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id,
                                series_id, occurrence_date, starts_at, ends_at,
                                price_cents, currency, notes)
      VALUES (s.business_id, s.practitioner_id, s.service_id, s.customer_id,
              s.id, d,
              (d + s.start_time) AT TIME ZONE tz,
              (d + s.start_time) AT TIME ZONE tz + make_interval(mins => s.duration_minutes),
              s.price_cents, s.currency, s.notes)
      ON CONFLICT DO NOTHING;                  -- covers the overlap and the series/date unique key
      GET DIAGNOSTICS made = ROW_COUNT;
      created := created + made;
    END IF;
  END LOOP;

  UPDATE appointment_series SET generated_through = GREATEST(COALESCE(generated_through, to_d), to_d)
    WHERE id = s.id;
  RETURN created;
END $$ LANGUAGE plpgsql;

CREATE INDEX ON appointments (business_id, series_id, starts_at) WHERE series_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ON appointment_series (business_id, customer_id) WHERE deleted_at IS NULL;
```

Typical use:

```sql
-- Every Tuesday and Thursday at 09:00 for 8 weeks
INSERT INTO appointment_series (business_id, practitioner_id, service_id, customer_id,
    frequency, weekdays, start_date, start_time, ends_on, duration_minutes, price_cents, currency)
VALUES (:biz, :pract, :svc, :cust, 'weekly', '{2,4}', '2026-12-08', '09:00', '2027-02-02', 45, 6000, 'USD')
RETURNING id;

SELECT generate_occurrences(:series_id, current_date + 90);   -- run again nightly for open-ended series

-- Cancel the rest of a series from a date (future visits, past ones stay as history)
UPDATE appointments SET status = 'cancelled', cancelled_at = now()
 WHERE business_id = :biz AND series_id = :series_id
   AND starts_at >= :from AND status IN ('pending', 'confirmed') AND deleted_at IS NULL;
UPDATE appointment_series SET ends_on = (:from)::date - 1 WHERE id = :series_id;
```

To change "this and all following" (new time, new practitioner), end the old series as above and create a new one starting at that date.
