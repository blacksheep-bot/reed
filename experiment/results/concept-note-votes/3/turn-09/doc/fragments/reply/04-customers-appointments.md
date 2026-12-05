## customers and appointments

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| created_at | timestamptz NOT NULL | |

**appointments**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) for composite FKs from payments |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK → services |
| customer_id | uuid NOT NULL | composite FK → customers |
| starts_at | timestamptz NOT NULL | |
| ends_at | timestamptz NOT NULL | CHECK ends_at > starts_at |
| status | text NOT NULL | CHECK in ('pending','confirmed','completed','cancelled','no_show'); default 'confirmed' |
| price_cents | integer NOT NULL | snapshot of price at booking time |
| deposit_cents | integer NOT NULL | snapshot of required deposit |
| currency | char(3) NOT NULL | snapshot |
| notes | text | |
| cancelled_at | timestamptz | |
| created_at / updated_at | timestamptz NOT NULL | |

Key constraint and indexes:

```sql
ALTER TABLE appointments ADD CONSTRAINT no_practitioner_overlap
  EXCLUDE USING gist (
    practitioner_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status IN ('pending','confirmed'));

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (business_id, customer_id, starts_at DESC);
```
