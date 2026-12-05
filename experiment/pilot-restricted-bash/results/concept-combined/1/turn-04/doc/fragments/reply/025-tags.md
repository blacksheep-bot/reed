## Customer tags

```sql
-- Tag vocabulary, defined per business (e.g. 'VIP', 'allergy', 'new')
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL CHECK (length(btrim(name)) > 0),
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),   -- optional UI hint
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),                   -- case-insensitive via citext
  UNIQUE (business_id, id)                      -- target for composite FK
);

-- Many-to-many: a customer can have many tags, a tag many customers
CREATE TABLE customer_tags (
  business_id  uuid NOT NULL,
  customer_id  uuid NOT NULL,
  tag_id       uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags(business_id, id)      ON DELETE CASCADE
);

CREATE INDEX ON customer_tags (business_id, tag_id);         -- "all customers with tag X"
```
