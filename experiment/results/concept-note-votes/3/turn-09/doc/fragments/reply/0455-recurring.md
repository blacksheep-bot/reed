## Recurring appointments

A recurring booking is a **series** (the rule) that is **materialized** into ordinary `appointments` rows, one per occurrence. Each occurrence is a real row, so the overlap constraint, payments, reminders, cancellation and reporting all work unchanged. The series only stores the rule and how far it has been generated.

**appointment_series**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| practitioner_id, service_id, customer_id | uuid NOT NULL | composite FKs, as on `appointments` |
| frequency | text NOT NULL | CHECK in ('daily','weekly','monthly') |
| interval_count | integer NOT NULL | default 1, CHECK > 0 (every 2 weeks = `weekly`, 2) |
| by_weekday | smallint[] | weekly only; 0–6 (0 = Sunday); null means the weekday of `start_date` |
| start_date | date NOT NULL | first occurrence, local to business timezone |
| start_time | time NOT NULL | wall-clock time in business timezone |
| until_date | date | last possible date |
| occurrence_count | integer | CHECK > 0 |
| materialized_through | date | latest date already generated |
| notes | text | copied to each occurrence |
| created_at / updated_at / deleted_at | timestamptz | |

Constraints: `CHECK (until_date IS NOT NULL OR occurrence_count IS NOT NULL)`, so every series is bounded. `CHECK (until_date IS NULL OR until_date >= start_date)`. `CHECK (by_weekday IS NULL OR frequency = 'weekly')`. Monthly repeats on the day of month of `start_date`. Months without that day (such as the 31st) are skipped by the generator, or clamped to the last day if you prefer.

**Changes to appointments**

```sql
ALTER TABLE appointments
  ADD COLUMN series_id uuid,
  ADD COLUMN occurrence_date date,  -- the local date this occurrence was generated for
  ADD CONSTRAINT appointments_series_fk FOREIGN KEY (business_id, series_id)
    REFERENCES appointment_series (business_id, id),
  ADD CONSTRAINT series_cols_together CHECK ((series_id IS NULL) = (occurrence_date IS NULL));

-- One row per occurrence, even after it is cancelled or moved, so the generator never recreates it
CREATE UNIQUE INDEX appointments_series_occurrence
  ON appointments (series_id, occurrence_date) WHERE series_id IS NOT NULL;
```

**Materializing.** A job generates occurrences up to a rolling horizon (say 6 months ahead), and also runs at creation. It inserts with `ON CONFLICT DO NOTHING`, which covers both the unique index (already generated) and the exclusion constraint (practitioner busy). Compare expected and inserted rows to report skipped dates to the user.

```sql
-- app computes (occurrence_date, starts_at, ends_at) in the business timezone, e.g.
--   (d + start_time) AT TIME ZONE businesses.timezone
INSERT INTO appointments (business_id, practitioner_id, service_id, customer_id, starts_at, ends_at,
                          price_cents, deposit_cents, currency, series_id, occurrence_date)
SELECT s.business_id, s.practitioner_id, s.service_id, s.customer_id, o.starts_at, o.ends_at,
       sv.price_cents, sv.deposit_cents, sv.currency, s.id, o.occurrence_date
FROM appointment_series s
JOIN services sv ON sv.business_id = s.business_id AND sv.id = s.service_id
CROSS JOIN LATERAL unnest($1::date[], $2::timestamptz[], $3::timestamptz[])
     AS o(occurrence_date, starts_at, ends_at)
WHERE s.id = $4
ON CONFLICT DO NOTHING
RETURNING id, occurrence_date;
UPDATE appointment_series SET materialized_through = $5 WHERE id = $4;
```

**Editing and cancelling**

- **One occurrence:** edit or cancel that appointment row. Its `(series_id, occurrence_date)` stays, so it is not regenerated. Moving it keeps the original `occurrence_date`.
- **This and following:** set `until_date` on the old series to the day before. Cancel its later live occurrences. Create a new series from that date with the changes.
- **Whole series:** soft-delete the series and cancel its future `pending`/`confirmed` occurrences. Past ones stay as history.
- Deposits are per occurrence: each appointment snapshots its own price and deposit. Whether to charge the first only or every occurrence is app policy.
