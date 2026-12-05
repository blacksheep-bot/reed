## Customer tags

Each business defines its own tags (for example `VIP`, `new`, `allergy`), and any number of them can be attached to a customer. A join table links the two, and composite FKs keep both sides in the same business.

```sql
CREATE TABLE tags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         citext NOT NULL,               -- case-insensitive: 'VIP' = 'vip'
  color        text CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, name)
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

-- "all customers with tag X"
CREATE INDEX ON customer_tags (tag_id, customer_id);
```

Usage:

- **Tag a customer:** `INSERT INTO customer_tags (business_id, customer_id, tag_id) VALUES (...) ON CONFLICT DO NOTHING;`
- **Filter by tag:** join `customer_tags` on `tag_id`. For customers having all of several tags, group by `customer_id` and use `HAVING count(*) = <n>`.
- **Delete a tag:** cascades and removes it from every customer.
