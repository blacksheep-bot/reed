## staff, staff_services, staff_working_hours, staff_time_off

**staff**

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

**staff_services** (which staff perform which service)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| staff_id | uuid | composite FK (business_id, staff_id) |
| service_id | uuid | composite FK (business_id, service_id) |
| price_cents | integer | optional override, CHECK >= 0 |
| | | PK (business_id, staff_id, service_id) |

**staff_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, staff_id | uuid | composite FK |
| weekday | smallint | CHECK 0–6 |
| start_time, end_time | time | CHECK end_time > start_time |

**staff_time_off**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id, staff_id | uuid | composite FK |
| during | tstzrange | NOT NULL |
| reason | text | |
