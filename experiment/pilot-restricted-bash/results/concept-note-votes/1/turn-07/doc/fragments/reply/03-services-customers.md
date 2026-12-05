## services and customers

**services**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| description | text | |
| duration_minutes | integer | check > 0 |
| buffer_minutes | integer | not null default 0, cleanup time after |
| price_cents | integer | check >= 0 |
| is_active | boolean | not null default true |

**practitioner_services** (who can perform what)

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | FK businesses, not null |
| practitioner_id | uuid | composite FK (`practitioner_id`, `business_id`) to practitioners |
| service_id | uuid | composite FK (`service_id`, `business_id`) to services |
| price_cents_override | integer | nullable |

PK is (`practitioner_id`, `service_id`). The composite FKs guarantee both sides belong to the same business.

**customers**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | text | not null |
| email | citext | unique per business where not null |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | not null default false |
| deleted_at | timestamptz | soft delete / anonymisation |
