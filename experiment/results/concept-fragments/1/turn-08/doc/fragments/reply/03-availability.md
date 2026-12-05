## Supporting tables (who does what, and when)

```sql
CREATE TABLE practitioner_services (
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  deleted_at  timestamptz,                      -- to re-add a removed pair, clear this instead of inserting
  PRIMARY KEY (practitioner_id, service_id),
  FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE practitioner_working_hours (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  start_time  time NOT NULL,                    -- local to businesses.timezone
  end_time    time NOT NULL,
  deleted_at  timestamptz,
  CHECK (end_time > start_time),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);

CREATE INDEX practitioner_working_hours_idx ON practitioner_working_hours (business_id, practitioner_id, weekday);
```
