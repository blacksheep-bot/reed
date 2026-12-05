## Customer tags

Tags are defined per business and attached to customers through a join table. Tag names are unique per business, case-insensitively.

**tags**

| column | type | notes |
|---|---|---|
| id | uuid PK | |
| business_id | uuid NOT NULL FK → businesses | UNIQUE (business_id, id) |
| name | citext NOT NULL | UNIQUE (business_id, name) |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz NOT NULL | default `now()` |

**customer_tags** (many-to-many)

| column | type | notes |
|---|---|---|
| business_id | uuid NOT NULL | |
| customer_id | uuid NOT NULL | composite FK (business_id, customer_id) → customers, ON DELETE CASCADE |
| tag_id | uuid NOT NULL | composite FK (business_id, tag_id) → tags, ON DELETE CASCADE |
| created_at | timestamptz NOT NULL | default `now()` |
| | | PRIMARY KEY (customer_id, tag_id) |

The composite FKs mean a customer can only get a tag from their own business. Index `(tag_id, customer_id)` to answer "all customers with tag X".
