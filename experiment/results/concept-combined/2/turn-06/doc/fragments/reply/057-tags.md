## Customer tags

```sql
-- Tags are defined per business, then attached to customers
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id),
  name         citext NOT NULL CHECK (length(btrim(name)) > 0),  -- 'VIP', 'vip' are the same tag
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),          -- optional UI colour
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

-- Many-to-many: a customer can have many tags, a tag many customers
CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  -- tenant-safe: customer and tag must belong to the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X" (the PK already covers "tags for customer Y")
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Example queries:

```sql
-- tag a customer (idempotent; also restores a previously removed link)
INSERT INTO customer_tags (business_id, customer_id, tag_id)
VALUES ($1, $2, $3)
ON CONFLICT (customer_id, tag_id) DO UPDATE SET deleted_at = NULL;

-- customers having ALL of a set of tags
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id AND ct.deleted_at IS NULL
JOIN tags t ON t.id = ct.tag_id AND t.deleted_at IS NULL
WHERE c.business_id = $1 AND c.deleted_at IS NULL AND t.name = ANY ($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);
```
