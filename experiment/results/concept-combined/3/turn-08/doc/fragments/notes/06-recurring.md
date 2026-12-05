# Recurring appointments assumptions
- Request: "Add recurring appointments." (no detail given)
- Chose: appointment_series (rule) + materialized appointments rows (series_id, occurrence_date, is_exception). Horizon ~12 months, daily extender job.
- Assumed: daily/weekly/monthly with interval and weekdays only (no RRULE, no "2nd Tuesday"); series must be bounded by until_date or occurrence_count; local date + business time zone snapshot for DST.
- Assumed: conflicting dates are skipped and reported, not fatal; deposits/refunds are per occurrence; series edit "this and later" = split series.
- Not decided: whether deposit is charged once for the series or per occurrence, customer-facing UI for conflicts, behavior when a business changes time zone, series price changes after creation, what happens to future occurrences if a practitioner is deactivated.
- Table count is now 12 (notes 03-tags-dropped says 11; it was before series). Not run against Postgres; SQL unverified. `ON CONFLICT`/savepoint use is described, not tested.
