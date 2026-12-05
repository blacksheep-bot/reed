## Services and customers

```sql
CREATE TABLE services (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name             text        NOT NULL,
    description      text,
    duration_minutes integer     NOT NULL CHECK (duration_minutes > 0),
    buffer_minutes   integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes >= 0),
    price_cents      integer     NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
    currency         char(3)     NOT NULL DEFAULT 'USD',
    active           boolean     NOT NULL DEFAULT true,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,
    UNIQUE (business_id, id)
);

-- Which practitioners can perform which services
CREATE TABLE practitioner_services (
    business_id uuid NOT NULL,
    practitioner_id    uuid NOT NULL,
    service_id  uuid NOT NULL,
    deleted_at  timestamptz,                  -- re-adding a pairing = clear this, not a new row
    PRIMARY KEY (practitioner_id, service_id),
    FOREIGN KEY (business_id, practitioner_id)   REFERENCES practitioners(business_id, id)    ON DELETE CASCADE,
    FOREIGN KEY (business_id, service_id) REFERENCES services(business_id, id) ON DELETE CASCADE
);

CREATE TABLE customers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext,
    phone        text,
    notes        text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,
    UNIQUE (business_id, id),
    CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE UNIQUE INDEX customers_email_live ON customers (business_id, email) WHERE deleted_at IS NULL;
```
