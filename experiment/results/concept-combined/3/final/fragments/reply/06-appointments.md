## appointments

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| customer_id | uuid | composite FK (business_id, customer_id) |
| starts_at | timestamptz | NOT NULL |
| ends_at | timestamptz | NOT NULL, CHECK ends_at > starts_at |
| status | text | NOT NULL, default `'confirmed'`, CHECK in (`pending`,`confirmed`,`completed`,`cancelled`,`no_show`) |
| price_cents | integer | NOT NULL, price snapshot at booking time |
| deposit_cents | integer | NOT NULL, default 0, deposit required (snapshot) |
| series_id, occurrence_date, is_exception | | recurring bookings only, see Recurring appointments |
| notes | text | |
| cancelled_at | timestamptz | |
| cancel_reason | text | |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete; for entry mistakes and duplicates. Use `status = 'cancelled'` for real cancellations |
| | | UNIQUE (business_id, id), the target of the payments composite FK |

Double-booking guard:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL);
```

The `deleted_at IS NULL` condition frees the slot when an appointment is soft-deleted. Restoring one re-runs the constraint, so it fails if someone has since booked that slot.

Indexes: `(business_id, starts_at)`, `(business_id, customer_id, starts_at DESC)`. The exclusion constraint already indexes `(practitioner_id, time range)`.
