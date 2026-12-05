## Customer tags

Tags are defined per business and attached to customers through a join table.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 50),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);
-- "VIP" and "vip" are the same tag (citext)
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE UNIQUE INDEX customer_tags_live ON customer_tags (customer_id, tag_id) WHERE deleted_at IS NULL;
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id) WHERE deleted_at IS NULL;
```

Find customers with all of several tags:

```sql
SELECT c.* FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id AND ct.deleted_at IS NULL
JOIN tags t ON t.id = ct.tag_id AND t.deleted_at IS NULL
WHERE c.business_id = $1 AND c.deleted_at IS NULL AND t.name = ANY($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);   -- drop HAVING for "any of"
```
