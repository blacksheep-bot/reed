## services

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | text | NOT NULL |
| description | text | |
| duration_minutes | integer | NOT NULL, CHECK > 0 |
| buffer_minutes | integer | NOT NULL, default 0, CHECK >= 0 |
| price_cents | integer | NOT NULL, CHECK >= 0 |
| deposit_cents | integer | NOT NULL, default 0, CHECK >= 0 AND <= price_cents |
| active | boolean | NOT NULL, default true |
| created_at / updated_at | timestamptz | |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) |
