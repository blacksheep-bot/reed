## Appointments

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id), not null |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id), not null |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | price snapshot at booking time |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |

Constraints and indexes:

```sql
-- no overlapping active bookings for one practitioner
ALTER TABLE appointments ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status = 'booked');

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at);
```
