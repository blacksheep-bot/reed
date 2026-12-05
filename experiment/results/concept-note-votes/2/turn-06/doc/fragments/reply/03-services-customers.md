## Services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | default 0, check >= 0 |
| price_cents | integer | check >= 0 |
| currency | char(3) | default business currency, ISO 4217 |
| active | boolean | default true |
| | | UNIQUE (business_id, id) |

**practitioners_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| business_id | bigint | FK → businesses, not null |
| practitioner_id | bigint | FK (business_id, practitioner_id) → practitioners (business_id, id) |
| service_id | bigint | FK (business_id, service_id) → services (business_id, id) |
| | | PK (practitioner_id, service_id) |

**customers**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | text | not null |
| email | citext | unique per business (partial, where not null) |
| phone | text | |
| notes | text | |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |
