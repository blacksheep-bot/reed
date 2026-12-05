## businesses and practitioners

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | not null |
| slug | citext | unique, used in public booking URLs |
| timezone | text | not null, IANA name e.g. `Europe/London` |
| currency | char(3) | not null, ISO 4217 |
| email | citext | |
| phone | text | |
| is_active | boolean | not null default true |

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| is_bookable | boolean | not null default true |
| deleted_at | timestamptz | soft delete |

**practitioner_working_hours** (weekly recurring availability)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | not null, composite FK (`practitioner_id`, `business_id`) to practitioners |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |
