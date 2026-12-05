## Services and customers

**services**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| description | text | |
| duration_minutes | integer NOT NULL | CHECK > 0 |
| buffer_minutes | integer NOT NULL | default 0, cleanup time after |
| price_cents | integer NOT NULL | CHECK >= 0 |
| currency | char(3) NOT NULL | ISO 4217 |
| is_active | boolean NOT NULL | default true |
| created_at, updated_at | timestamptz NOT NULL | |

**practitioner_services** (who can perform what; many-to-many)

| column | type | notes |
|---|---|---|
| business_id | uuid NOT NULL | |
| practitioner_id | uuid NOT NULL | composite FK (business_id, practitioner_id) → practitioners |
| service_id | uuid NOT NULL | composite FK (business_id, service_id) → services |
| price_cents_override | integer | null = use service price |
| | | PRIMARY KEY (practitioner_id, service_id); both FKs share `business_id`, so cross-business pairings are impossible |

**customers**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | text NOT NULL | |
| email | citext | UNIQUE (business_id, email) |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean NOT NULL | default false |
| created_at, updated_at | timestamptz NOT NULL | |
