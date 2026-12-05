## recurring appointments: the series

A recurring booking is one `appointment_series` row (the rule) plus ordinary `appointments` rows, one per occurrence (see the next sections). Every occurrence is a real appointment, so the double-booking constraint, payments, cancellation and the audit log all work on it unchanged. This table must be created before `appointments`.

```sql
CREATE TYPE recurrence_freq AS ENUM ('daily', 'weekly', 'monthly');

CREATE TABLE appointment_series (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id        uuid            NOT NULL,
  practitioner_id    uuid            NOT NULL,
  service_id         uuid            NOT NULL,
  customer_id        uuid            NOT NULL,

  -- the rule
  frequency          recurrence_freq NOT NULL,
  interval_count     integer         NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays           smallint[],     -- weekly only, 0 = Sunday; NULL = same weekday as start_date
  start_date         date            NOT NULL,   -- first occurrence, local date
  start_time         time            NOT NULL,   -- local wall-clock time, same every occurrence
  timezone           text            NOT NULL,   -- copied from businesses.timezone so a later change doesn't move bookings
  until_date         date,           -- last possible date (inclusive)...
  occurrence_count   integer         CHECK (occurrence_count > 0),  -- ...or a total count. Both NULL = open-ended
  materialized_through date,         -- occurrences exist up to here

  -- snapshots copied onto each occurrence
  duration_minutes   integer         NOT NULL CHECK (duration_minutes > 0),
  price_cents        integer         NOT NULL CHECK (price_cents >= 0),
  deposit_cents      integer         NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
  currency           char(3)         NOT NULL,
  notes              text,

  created_at         timestamptz     NOT NULL DEFAULT now(),
  updated_at         timestamptz     NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  CHECK (until_date IS NULL OR occurrence_count IS NULL),        -- at most one end rule
  CHECK (until_date IS NULL OR until_date >= start_date),
  CHECK (deposit_cents <= price_cents),
  CHECK (weekdays IS NULL OR (frequency = 'weekly'
         AND cardinality(weekdays) > 0
         AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),

  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE INDEX appointment_series_open_idx ON appointment_series (business_id, materialized_through)
  WHERE deleted_at IS NULL AND until_date IS NULL AND occurrence_count IS NULL;
```
