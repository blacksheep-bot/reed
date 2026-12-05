## appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid        NOT NULL,
  practitioner_id     uuid        NOT NULL,
  service_id   uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer    NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),  -- snapshot of deposit due
  currency     char(3)     NOT NULL,
  notes        text,
  cancelled_at timestamptz,
  series_id    uuid,          -- set when generated from a recurring series
  occurrence_date date,       -- the series' original local date for this slot; stays put if the appointment is moved
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,

  CHECK (ends_at > starts_at),
  CHECK (deposit_cents <= price_cents),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),

  UNIQUE (business_id, id),   -- target for payments' composite FK

  -- every reference must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),  -- skipped when series_id is NULL

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_service_idx        ON appointments (service_id);

-- one live appointment per series date (makes regenerating a series safe)
CREATE UNIQUE INDEX appointments_series_occurrence_live
  ON appointments (series_id, occurrence_date)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL;
```
