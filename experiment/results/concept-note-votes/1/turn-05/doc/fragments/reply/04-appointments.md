## Appointments

**appointments**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | UNIQUE (business_id, id) |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK (business_id, service_id) → services |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at; snapshot of duration + buffer |
| status | text NOT NULL | CHECK in (`pending`,`confirmed`,`completed`,`cancelled`,`no_show`); default `confirmed` |
| price_cents | integer NOT NULL | snapshot at booking time |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| cancellation_reason | text | |
| created_at, updated_at | timestamptz NOT NULL | |

No double-booking a practitioner:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at DESC)`, `(practitioner_id, starts_at)`.
