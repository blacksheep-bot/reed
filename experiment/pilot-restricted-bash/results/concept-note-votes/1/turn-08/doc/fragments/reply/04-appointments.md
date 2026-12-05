## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | FK practitioners, not null |
| service_id | uuid | FK services, not null |
| customer_id | uuid | FK customers, not null |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, check `ends_at > starts_at` |
| status | text | check in (`booked`,`completed`,`cancelled`,`no_show`), default `booked` |
| price_cents | integer | snapshot of price at booking time |
| customer_notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |

Prevent double-booking a practitioner at the database level:

```sql
alter table appointments add constraint no_practitioner_overlap
  exclude using gist (
    practitioner_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('booked') and deleted_at is null);
```

Suggested indexes: `(business_id, starts_at)`, `(customer_id, starts_at desc)`.

Tenant safety: `practitioners`, `services`, `customers` are unique on (`id`, `business_id`), and `appointments` uses composite FKs to them so a row can't reference another business's practitioner, service or customer. `appointments` is itself unique on (`id`, `business_id`) so `payments` can reference it the same way, as can `payments.refund_of_id` to `payments (id, business_id)`.
