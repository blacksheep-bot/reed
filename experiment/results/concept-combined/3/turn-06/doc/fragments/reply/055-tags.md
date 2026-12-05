## customer_tags, customer_tag_assignments

Tags are defined once per business and then attached to customers through a join table, so renaming or recoloring a tag changes it everywhere and a customer can carry many tags.

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK → businesses, NOT NULL |
| name | citext | NOT NULL, CHECK `length(btrim(name)) BETWEEN 1 AND 50`, partial UNIQUE (business_id, name) WHERE `deleted_at IS NULL`, so "VIP" and "vip" are one tag |
| color | text | optional, CHECK `color ~ '^#[0-9a-fA-F]{6}$'` |
| description | text | |
| created_at / updated_at | timestamptz | NOT NULL, default `now()` |
| deleted_at | timestamptz | soft delete |
| | | UNIQUE (business_id, id) for composite FKs |

**customer_tag_assignments**

| Column | Type | Notes |
|---|---|---|
| business_id | uuid | NOT NULL |
| customer_id | uuid | composite FK (business_id, customer_id), default `NO ACTION` |
| tag_id | uuid | composite FK (business_id, tag_id), default `NO ACTION` |
| assigned_by_practitioner_id | uuid | composite FK (business_id, practitioner_id), null if automatic or imported |
| created_at | timestamptz | NOT NULL, default `now()` |
| deleted_at | timestamptz | soft delete; re-tagging clears it instead of inserting |
| | | PK (customer_id, tag_id) |

Indexes: the PK serves "tags for a customer". Add `(tag_id, customer_id)` for "all customers with this tag".

Typical queries:

```sql
-- customers with ALL of the given tags
SELECT c.*
FROM customers c
JOIN customer_tag_assignments a ON a.customer_id = c.id
JOIN customer_tags t ON t.id = a.tag_id
WHERE c.business_id = $1 AND t.name = ANY($2::citext[])
  AND c.deleted_at IS NULL AND a.deleted_at IS NULL AND t.deleted_at IS NULL
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);
```

Because the composite FKs include `business_id`, a customer can't be given another business's tag. Soft-deleting a tag or a customer does not touch the assignments. Queries filter on all the `deleted_at` columns (see Soft deletes), so the assignments disappear from results and come back if the tag or customer is restored.
