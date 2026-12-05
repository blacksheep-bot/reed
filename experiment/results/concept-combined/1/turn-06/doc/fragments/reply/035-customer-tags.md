## customer tags

Each business defines its own tags (for example "VIP" or "allergy: latex") and attaches any number of them to a customer.

```sql
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        citext      NOT NULL,          -- case-insensitive: 'VIP' = 'vip'
  color       text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),  -- optional UI hint
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (business_id, id)                   -- target for composite FK
);

CREATE UNIQUE INDEX tags_name_live ON tags (business_id, name) WHERE deleted_at IS NULL;

CREATE TABLE customer_tags (
  business_id uuid        NOT NULL,
  customer_id uuid        NOT NULL,
  tag_id      uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

-- "all customers with tag X"
CREATE INDEX customer_tags_tag_idx ON customer_tags (tag_id, customer_id);
```

Usage: insert into `tags` once per label, then tag a customer with `INSERT INTO customer_tags (business_id, customer_id, tag_id) ...`. Re-tagging is idempotent, and also restores a removed tag: `ON CONFLICT (customer_id, tag_id) DO UPDATE SET deleted_at = NULL`. Soft-deleting a tag does not remove it from customers' `customer_tags` rows, so join through `tags` and filter `tags.deleted_at IS NULL` (see soft deletes below).
