## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| staff_id | uuid | FK staff, not null |
| service_id | uuid | FK services, not null |
| customer_id | uuid | FK customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | snapshot of price at booking time |
| customer_notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |

Prevent double-booking a staff member at the database level:

```sql
alter table appointments add constraint no_staff_overlap
  exclude using gist (
    staff_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('booked'));
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at desc)`.

Tenant safety: make `staff`, `services`, `customers` unique on (`id`, `business_id`) and use composite FKs from `appointments` so a row can't reference another business's staff or customer.
