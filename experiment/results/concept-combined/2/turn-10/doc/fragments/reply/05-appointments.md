## Appointments

```sql
CREATE TABLE appointments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  practitioner_id  uuid NOT NULL,
  service_id   uuid NOT NULL,
  customer_id  uuid NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       appointment_status NOT NULL DEFAULT 'pending',
  price_cents  integer NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
  deposit_cents integer NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),  -- snapshot
  currency     char(3) NOT NULL,
  notes        text,
  series_id    uuid,   -- set when this is an occurrence of a recurring series
  occurrence_date date, -- the local date the rule produced; stays put if the appointment is moved
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,  -- soft delete (distinct from status = 'cancelled')

  CHECK (ends_at > starts_at),
  CHECK ((series_id IS NULL) = (occurrence_date IS NULL)),
  UNIQUE (series_id, occurrence_date),  -- one row per occurrence, even if cancelled/deleted: regeneration is idempotent

  UNIQUE (business_id, id),  -- target for tenant-safe FKs from payments

  -- tenant-safe foreign keys: all referenced rows must belong to the same business
  FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
  FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, series_id)   REFERENCES appointment_series(business_id, id),

  -- a practitioner cannot have overlapping active appointments
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending', 'confirmed') AND deleted_at IS NULL)
);

CREATE INDEX appointments_business_start_idx ON appointments (business_id, starts_at);
CREATE INDEX appointments_customer_idx       ON appointments (customer_id, starts_at DESC);
CREATE INDEX appointments_practitioner_start_idx    ON appointments (practitioner_id, starts_at);
CREATE INDEX practitioner_time_off_idx              ON practitioner_time_off USING gist (practitioner_id, during);
```
