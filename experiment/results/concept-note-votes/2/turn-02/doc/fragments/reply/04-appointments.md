## Appointments

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| staff_id | bigint | FK → staff, not null |
| service_id | bigint | FK → services, not null |
| customer_id | bigint | FK → customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | price snapshot at booking time |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at | timestamptz | default `now()` |

Constraints and indexes:

```sql
-- no overlapping active bookings for one staff member
ALTER TABLE appointments ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status = 'booked');

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at);
```
