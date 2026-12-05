## practitioners, services, practitioners_services, practitioners_working_hours

**practitioners**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| role | text NOT NULL | CHECK in ('owner','manager','provider') |
| is_active | boolean NOT NULL | default true |
| created_at | timestamptz NOT NULL | |
| | | UNIQUE (business_id, id) for composite FKs |

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, CHECK >= 0 |
| price_cents | integer NOT NULL | CHECK >= 0 |
| deposit_cents | integer NOT NULL | default 0, CHECK between 0 and price_cents; deposit required to book |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |

**practitioners_services** (which practitioners can perform which service)

| Column | Type | Notes |
|---|---|---|
| practitioner_id | uuid NOT NULL | PK (practitioner_id, service_id) |
| service_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to practitioners and services |

**practitioners_working_hours**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| business_id, practitioner_id | uuid NOT NULL | composite FK to practitioners |
| weekday | smallint NOT NULL | CHECK 0–6 (0 = Sunday) |
| start_time, end_time | time NOT NULL | local to business timezone; CHECK end > start |
