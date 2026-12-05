## Scheduling tables

```sql
-- Which staff can perform which services
CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

-- Recurring weekly hours, in the business's local time
CREATE TABLE staff_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff(business_id, id) ON DELETE CASCADE
);

-- One-off absences (holidays, sick days)
CREATE TABLE staff_time_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  during      tstzrange NOT NULL,
  reason      text,
  FOREIGN KEY (business_id, staff_id) REFERENCES staff(business_id, id) ON DELETE CASCADE
);
```
