## practitioners, practitioner_services, practitioner_working_hours, practitioner_time_off

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | partial UNIQUE (business_id, email) WHERE `deleted_at IS NULL` |
| phone | text | |
| role | text | CHECK in (`owner`,`admin`,`provider`) |
| is_bookable | boolean | NOT NULL, default true |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) for composite FKs |

**practitioner_services** (which practitioners perform which service)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| price_cents | integer | optional override, CHECK >= 0 |
| deleted_at | timestamptz | soft delete; re-adding the pair clears it instead of inserting |
| | | PK (business_id, practitioner_id, service_id) |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| weekday | smallint | CHECK 0–6 |
| start_time, end_time | time | CHECK end_time > start_time |
| deleted_at | timestamptz | soft delete |

**practitioner_time_off**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| during | tstzrange | NOT NULL |
| reason | text | |
| deleted_at | timestamptz | soft delete |
