## Supporting tables (who does what, and when)

```sql
CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id)   REFERENCES staff(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE staff_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                    -- local to businesses.timezone
  end_time    time NOT NULL,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff(business_id, id) ON DELETE CASCADE
);

CREATE INDEX staff_working_hours_idx ON staff_working_hours (business_id, staff_id, weekday);
```
