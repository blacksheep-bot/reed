## Customer tags

Tags are defined per business and attached to customers through a join table.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 50),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)          -- "VIP" and "vip" are the same tag
);

CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Find customers with all of several tags:

```sql
SELECT c.* FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name = ANY($2::citext[])
GROUP BY c.id
HAVING count(*) = cardinality($2::citext[]);   -- drop HAVING for "any of"
```
