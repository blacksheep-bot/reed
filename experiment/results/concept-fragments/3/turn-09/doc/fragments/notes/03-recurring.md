# Recurring appointments
- Added 042-recurring.md: appointment_series (rule: daily/weekly/monthly, interval, weekdays, until_date XOR max_occurrences) + series_id/occurrence_date on appointments; unique (series_id, occurrence_date) for idempotent generation.
- Materialized occurrences (90-day horizon, nightly extend); generation is app code, no SQL generator written. Monthly day-31 handling left to app.
- Fixed a pre-existing syntax error (trailing comma in businesses DDL).
- Not run against live Postgres.
