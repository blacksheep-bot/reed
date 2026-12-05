## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | NOT NULL |
| slug | citext | NOT NULL, partial UNIQUE WHERE `deleted_at IS NULL` (public booking URL) |
| timezone | text | NOT NULL, default `'UTC'` (IANA name) |
| currency | char(3) | NOT NULL, default `'USD'` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz | NOT NULL, default `now()` |
| deleted_at | timestamptz | soft delete |
