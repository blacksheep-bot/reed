## Businesses and staff

**businesses**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| name | text | not null |
| slug | citext | unique, used in public URLs |
| timezone | text | not null, IANA name, e.g. `Europe/London` |
| email | citext | |
| phone | text | |
| created_at | timestamptz | default `now()` |

**staff**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business |
| role | text | check in (`owner`,`manager`,`provider`) |
| active | boolean | default true |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id), target of composite FKs |

**staff_working_hours** (weekly availability)

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| staff_id | bigint | not null, FK (business_id, staff_id) → staff (business_id, id), on delete cascade |
| weekday | smallint | check 0–6 |
| start_time | time | local to business timezone |
| end_time | time | check `end_time > start_time` |
