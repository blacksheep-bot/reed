## practitioners, practitioner_services, practitioner_working_hours, practitioner_time_off

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text | CHECK in (`owner`,`admin`,`provider`) |
| is_bookable | boolean | NOT NULL, default true |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| | | UNIQUE (business_id, id) for composite FKs |

**practitioner_services** (which practitioners perform which service)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| practitioner_id | uuid | composite FK (business_id, practitioner_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| price_cents | integer | optional override, CHECK >= 0 |
| | | PK (business_id, practitioner_id, service_id) |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| weekday | smallint | CHECK 0–6 |
| start_time, end_time | time | CHECK end_time > start_time |

**practitioner_time_off**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, practitioner_id | uuid | composite FK |
| during | tstzrange | NOT NULL |
| reason | text | |
