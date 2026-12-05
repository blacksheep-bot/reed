## Customer tags

Tags are per business and many-to-many with customers. Names are case-insensitive and unique within a business.

```sql
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext NOT NULL CHECK (length(btrim(name)) > 0),
  color       text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)
);

CREATE UNIQUE INDEX tags_name_live_idx ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  tag_id      uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  -- composite FKs keep a customer and tag in the same business
  FOREIGN KEY (business_id, customer_id) REFERENCES customers (business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags (business_id, id)      ON DELETE CASCADE
);

CREATE INDEX customer_tags_tag_idx ON customer_tags (business_id, tag_id);
```

Find customers with a tag: `SELECT c.* FROM customers c JOIN customer_tags ct ON ct.customer_id = c.id JOIN tags t ON t.id = ct.tag_id WHERE t.business_id = $1 AND t.name = 'vip' AND c.deleted_at IS NULL AND ct.deleted_at IS NULL AND t.deleted_at IS NULL;`
