## customers

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| email | citext | partial UNIQUE (business_id, email) WHERE `email IS NOT NULL AND deleted_at IS NULL` |
| phone | text | |
| notes | text | |
| marketing_opt_in | boolean | NOT NULL, default false |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) |

Customers are per business, not global, so one person booking at two businesses gets two rows and neither business sees the other's data.
