## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  deleted_at      timestamptz,
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id)      ON DELETE CASCADE
);

-- Weekly recurring availability, in the business's local time
CREATE TABLE practitioner_working_hours (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time      time NOT NULL,
  end_time        time NOT NULL,
  deleted_at      timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE TYPE recurrence_frequency AS ENUM ('daily', 'weekly', 'monthly');

-- The rule for a repeating appointment (see "Recurring appointments")
CREATE TABLE appointment_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id       uuid NOT NULL,
  customer_id      uuid NOT NULL,
  frequency        recurrence_frequency NOT NULL,
  interval_count   smallint NOT NULL DEFAULT 1 CHECK (interval_count > 0),  -- every N days/weeks/months
  weekdays         smallint[],                  -- weekly only; 0 = Sunday; NULL = weekday of start_date
  start_date       date NOT NULL,               -- first occurrence, business-local date
  start_time       time NOT NULL,               -- business-local wall-clock time
  ends_on          date,                        -- last possible date; NULL = open-ended
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),   -- snapshots, as on appointments
  price_cents      integer NOT NULL CHECK (price_cents >= 0),
  currency         char(3) NOT NULL,
  notes            text,
  generated_through date,                       -- occurrences exist up to this date
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK (ends_on IS NULL OR ends_on >= start_date),
  CHECK (weekdays IS NULL OR (frequency = 'weekly'
         AND cardinality(weekdays) > 0
         AND weekdays <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id)
);

CREATE TABLE appointments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id      uuid NOT NULL,
  customer_id     uuid NOT NULL,
  series_id       uuid,                         -- set if generated from a recurring series
  occurrence_date date,                         -- the local date this occurrence was generated for
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          appointment_status NOT NULL DEFAULT 'pending',
  price_cents     integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  currency        char(3) NOT NULL,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz,
  deleted_at      timestamptz,
  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  UNIQUE (business_id, id),                     -- target for payments FK
  -- one row per series date, even after soft delete, so regenerating can't duplicate
  UNIQUE (series_id, occurrence_date),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)      REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id)     REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)       REFERENCES appointment_series(business_id, id),
  -- no double-booking a practitioner (a soft-deleted appointment frees its slot)
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at) WHERE deleted_at IS NULL;
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday) WHERE deleted_at IS NULL;
```
