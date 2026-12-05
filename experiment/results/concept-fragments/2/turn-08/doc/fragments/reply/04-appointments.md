## Appointments

```sql
CREATE TABLE appointments (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL,
    practitioner_id     uuid        NOT NULL,
    service_id   uuid        NOT NULL,
    customer_id  uuid        NOT NULL,
    starts_at    timestamptz NOT NULL,
    ends_at      timestamptz NOT NULL,
    status       text        NOT NULL DEFAULT 'confirmed'
                 CHECK (status IN ('pending','confirmed','completed','cancelled','no_show')),
    price_cents  integer     NOT NULL CHECK (price_cents >= 0),  -- snapshot at booking time
    currency     char(3)     NOT NULL,
    notes        text,
    cancelled_at timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,

    CHECK (ends_at > starts_at),

    UNIQUE (business_id, id),                         -- target for composite FKs (payments)

    FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners(business_id, id),
    FOREIGN KEY (business_id, service_id)  REFERENCES services(business_id, id),
    FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),

    -- No double-booking: one practitioner cannot have overlapping live appointments
    EXCLUDE USING gist (
        practitioner_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (status IN ('pending','confirmed') AND deleted_at IS NULL)
);

CREATE INDEX ON appointments (business_id, starts_at);
CREATE INDEX ON appointments (customer_id, starts_at DESC);
CREATE INDEX ON appointments (practitioner_id, starts_at);
```
