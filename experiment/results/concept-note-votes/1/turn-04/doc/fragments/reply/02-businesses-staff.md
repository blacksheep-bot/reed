## Businesses and staff

**businesses**

| column | type | notes |
|---|---|---|
| id | uuid PK | default `gen_random_uuid()` |
| name | text NOT NULL | |
| slug | text NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| address | jsonb | |
| created_at, updated_at | timestamptz NOT NULL | default `now()` |

**staff**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in (`owner`,`manager`,`provider`) |
| is_active | boolean NOT NULL | default true |
| created_at, updated_at | timestamptz NOT NULL | |

Also `UNIQUE (business_id, id)` so child tables can use a composite FK that enforces same-business.

**staff_working_hours** (weekly recurring availability)

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | |
| staff_id | uuid NOT NULL | composite FK (business_id, staff_id) → staff, ON DELETE CASCADE |
| weekday | smallint NOT NULL | CHECK 0–6 |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |

**staff_time_off**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL | |
| staff_id | uuid NOT NULL | composite FK (business_id, staff_id) → staff, ON DELETE CASCADE |
| period | tstzrange NOT NULL | |
| reason | text | |
