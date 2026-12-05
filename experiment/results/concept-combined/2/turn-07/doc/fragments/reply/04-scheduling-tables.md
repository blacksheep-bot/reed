## Scheduling tables

```sql
-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,   -- re-adding a removed link = UPDATE ... SET deleted_at = NULL
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Recurring weekly hours, in the business's local time
CREATE TABLE practitioner_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

-- One-off absences (holidays, sick days)
CREATE TABLE practitioner_time_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  during      tstzrange NOT NULL,
  reason      text,
  deleted_at  timestamptz,
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
```
