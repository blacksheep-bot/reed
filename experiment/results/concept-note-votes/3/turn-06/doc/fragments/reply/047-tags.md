## customer tags

Each business defines its own tags and applies them to customers (for example `VIP`, `new`, `allergy`). Tags are many-to-many.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | UNIQUE (business_id, id) |
| business_id | uuid NOT NULL FK → businesses | |
| name | citext NOT NULL | UNIQUE (business_id, name) |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz NOT NULL | `default now()` |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | uuid NOT NULL | PK (customer_id, tag_id) |
| tag_id | uuid NOT NULL | |
| business_id | uuid NOT NULL | composite FKs to customers and tags, so a customer can't get another business's tag |
| created_at | timestamptz NOT NULL | |

```sql
CREATE INDEX ON customer_tags (business_id, tag_id);  -- find customers by tag
```

Tags are soft-deleted. Soft-deleting a tag also soft-deletes its `customer_tags` rows (see the soft deletes section). The `ON DELETE CASCADE` on the tag FK only applies to maintenance hard deletes.
