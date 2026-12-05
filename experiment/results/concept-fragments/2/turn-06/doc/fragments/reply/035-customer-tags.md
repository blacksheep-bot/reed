## Customer tags

Tags are defined per business and attached to customers through a join table. Each business has its own tag vocabulary (for example `VIP`, `allergy`, `prefers-mornings`).

```sql
CREATE TABLE tags (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         citext      NOT NULL,                 -- case-insensitive: 'vip' = 'VIP'
    color        text        CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
    created_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,
    UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
    business_id  uuid        NOT NULL,
    customer_id  uuid        NOT NULL,
    tag_id       uuid        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,                          -- re-tagging = clear this, not a new row
    PRIMARY KEY (customer_id, tag_id),
    FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
    FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);
CREATE INDEX ON customer_tags (tag_id, customer_id);   -- "all customers with tag X"
```

Customers with a given tag:

```sql
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t           ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name = 'VIP'
  AND c.deleted_at IS NULL AND t.deleted_at IS NULL AND ct.deleted_at IS NULL;
```
