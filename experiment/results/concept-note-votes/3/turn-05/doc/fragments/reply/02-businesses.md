## businesses

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | `default gen_random_uuid()` |
| name | text NOT NULL | |
| slug | citext NOT NULL UNIQUE | public booking URL |
| timezone | text NOT NULL | IANA name, e.g. `Europe/Berlin` |
| email | citext | |
| phone | text | |
| created_at / updated_at | timestamptz NOT NULL | `default now()` |
| deleted_at | timestamptz | soft delete |
