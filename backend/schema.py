"""Idempotent bootstrap for the single-operator pilot, one schema per database."""

SUPPLY = """
CREATE TABLE IF NOT EXISTS sample_migrations (name text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS products (
    sku text PRIMARY KEY, name text NOT NULL, unit text NOT NULL
);
CREATE TABLE IF NOT EXISTS locations (
    id text PRIMARY KEY, name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('supplier','warehouse','customer','distribution')),
    lon double precision CHECK (lon BETWEEN -180 AND 180),
    lat double precision CHECK (lat BETWEEN -90 AND 90),
    CHECK ((lon IS NULL) = (lat IS NULL))
);
CREATE TABLE IF NOT EXISTS pending_location_keys (
    location_id text PRIMARY KEY REFERENCES locations(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS quotes (
    supplier_id text REFERENCES locations(id), sku text REFERENCES products(sku),
    unit_price numeric(30,18) NOT NULL CHECK (unit_price > 0),
    currency text NOT NULL DEFAULT 'HKD', PRIMARY KEY(supplier_id,sku)
);
CREATE SEQUENCE IF NOT EXISTS ai_log_no;

-- Log of AI suggestion follow/override decisions. No foreign keys: must not block product/location deletion or demo reset.
CREATE TABLE IF NOT EXISTS ai_suggestion_log (
    id text PRIMARY KEY DEFAULT ('AIL-' || nextval('ai_log_no')::text),
    sku text NOT NULL,
    warehouse_id text NOT NULL,
    suggestion_kind text NOT NULL DEFAULT 'purchase',
    suggested_qty numeric(30,18) NOT NULL CHECK (suggested_qty >= 0),
    decision text NOT NULL CHECK (decision IN ('followed','overridden')),
    actual_qty numeric(30,18),
    note text NOT NULL DEFAULT '',
    context jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS ai_log_created ON ai_suggestion_log(created_at DESC);
"""

# Local key registries allow normal foreign keys in otherwise independent databases.
COMMON = """
CREATE TABLE IF NOT EXISTS product_keys (id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS warehouse_keys (id text PRIMARY KEY);
"""

SALES = COMMON + """
CREATE TABLE IF NOT EXISTS destination_keys (id text PRIMARY KEY);
CREATE SEQUENCE IF NOT EXISTS order_no;
CREATE TABLE IF NOT EXISTS orders (
    id text PRIMARY KEY DEFAULT ('SO-' || nextval('order_no')::text),
    request_id uuid NOT NULL UNIQUE,
    sku text NOT NULL REFERENCES product_keys,
    warehouse_id text NOT NULL REFERENCES warehouse_keys,
    destination_id text NOT NULL REFERENCES destination_keys,
    qty integer NOT NULL CHECK (qty BETWEEN 1 AND 1000000),
    initial_qty integer NOT NULL, revision integer NOT NULL DEFAULT 1,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('shipped','pending')),
    reason text DEFAULT 'waiting' CHECK (reason IN ('waiting','shortage')),
    correction_note text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS picks jsonb NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS order_events (
    order_id text REFERENCES orders, revision integer NOT NULL,
    qty integer NOT NULL, note text NOT NULL, posted boolean NOT NULL DEFAULT false,
    last_attempt timestamptz, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(order_id,revision)
);
ALTER TABLE order_events ADD COLUMN IF NOT EXISTS override_picks jsonb;
ALTER TABLE order_events ADD COLUMN IF NOT EXISTS pick_version integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS unposted_order_events ON order_events(last_attempt,created_at) WHERE NOT posted;
CREATE TABLE IF NOT EXISTS corrections (
    request_id uuid PRIMARY KEY, order_id text NOT NULL REFERENCES orders,
    base_revision integer NOT NULL, qty integer NOT NULL, note text NOT NULL
);
CREATE OR REPLACE FUNCTION prepare_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    pick jsonb;
    picked integer := 0;
    chosen text[] := '{}';
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- Direct SQL importers must satisfy the same structural contract as the API.
        IF jsonb_typeof(NEW.picks) IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION 'Picks must be a list' USING ERRCODE='23514';
        END IF;
        IF jsonb_array_length(NEW.picks)>200 THEN
            RAISE EXCEPTION 'Too many lots in one order' USING ERRCODE='23514';
        END IF;
        FOR pick IN SELECT value FROM jsonb_array_elements(NEW.picks) LOOP
            IF jsonb_typeof(pick->'lot_id') IS DISTINCT FROM 'string'
               OR length(trim(pick->>'lot_id')) NOT BETWEEN 1 AND 120
               OR (pick->>'lot_id')=ANY(chosen)
               OR jsonb_typeof(pick->'qty') IS DISTINCT FROM 'number'
               OR (pick->>'qty') !~ '^[1-9][0-9]{0,6}$' THEN
                RAISE EXCEPTION 'Invalid lot allocation' USING ERRCODE='23514';
            END IF;
            picked := picked + (pick->>'qty')::integer;
            chosen := array_append(chosen,pick->>'lot_id');
        END LOOP;
        IF cardinality(chosen)>0 AND picked<>NEW.qty THEN
            RAISE EXCEPTION 'Lot quantities must equal the order total' USING ERRCODE='23514';
        END IF;
        NEW.initial_qty := NEW.qty;
        NEW.revision := 1;
        NEW.status := 'pending';
        NEW.reason := 'waiting';
        NEW.correction_note := '';
    ELSE
        IF (NEW.id, NEW.request_id, NEW.sku, NEW.warehouse_id, NEW.destination_id, NEW.initial_qty, NEW.picks)
           IS DISTINCT FROM
           (OLD.id, OLD.request_id, OLD.sku, OLD.warehouse_id, OLD.destination_id, OLD.initial_qty, OLD.picks) THEN
            RAISE EXCEPTION 'Changing source keys is unsupported';
        END IF;
        IF NEW.qty <> OLD.qty THEN
            IF OLD.status <> 'shipped' OR NEW.qty >= OLD.qty OR length(trim(NEW.correction_note)) = 0 THEN
                RAISE EXCEPTION 'A downward correction to a shipped order requires a reason';
            END IF;
            NEW.revision := OLD.revision + 1;
            NEW.status := 'pending';
            NEW.reason := 'waiting';
        END IF;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_prepare ON orders;
CREATE TRIGGER order_prepare BEFORE INSERT OR UPDATE ON orders
    FOR EACH ROW EXECUTE FUNCTION prepare_order();
CREATE OR REPLACE FUNCTION queue_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.revision <> OLD.revision THEN
        INSERT INTO order_events(order_id,revision,qty,note)
        VALUES (NEW.id,NEW.revision,NEW.qty,NEW.correction_note);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS enqueue_order ON orders;
CREATE TRIGGER enqueue_order AFTER INSERT OR UPDATE OF qty ON orders
    FOR EACH ROW EXECUTE FUNCTION queue_order();
"""

INVENTORY = COMMON + """
CREATE TABLE IF NOT EXISTS supplier_keys (id text PRIMARY KEY);
CREATE SEQUENCE IF NOT EXISTS receipt_no;
CREATE TABLE IF NOT EXISTS lots (
    receipt_id text PRIMARY KEY DEFAULT ('RC-' || nextval('receipt_no')::text),
    lot_id text GENERATED ALWAYS AS ('LOT-' || receipt_id) STORED UNIQUE,
    request_id uuid NOT NULL UNIQUE, sku text NOT NULL REFERENCES product_keys,
    supplier_id text NOT NULL REFERENCES supplier_keys,
    warehouse_id text NOT NULL REFERENCES warehouse_keys,
    received_qty integer NOT NULL CHECK (received_qty BETWEEN 1 AND 1000000),
    remaining_qty integer NOT NULL CHECK (remaining_qty BETWEEN 0 AND received_qty),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS lots_fifo ON lots(warehouse_id,sku,created_at,receipt_id);
CREATE TABLE IF NOT EXISTS shipments (
    order_id text, revision integer, sku text NOT NULL REFERENCES product_keys,
    warehouse_id text NOT NULL REFERENCES warehouse_keys,
    destination_id text NOT NULL, target_qty integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(order_id,revision)
);
CREATE TABLE IF NOT EXISTS lot_movements (
    order_id text NOT NULL, revision integer NOT NULL, receipt_id text NOT NULL REFERENCES lots,
    shipped_delta integer NOT NULL CHECK(shipped_delta <> 0),
    PRIMARY KEY(order_id,revision,receipt_id),
    FOREIGN KEY(order_id,revision) REFERENCES shipments
);
"""

LOCATIONS = [
    ('SUP-01','大埔 · 青峰制品','supplier',114.1833,22.4564),
    ('SUP-02','沙田 · 朗晴实业','supplier',114.2124,22.3886),
    ('WH-01','葵涌主仓','warehouse',114.1419,22.3668),
    ('WH-02','荃湾西仓','warehouse',114.0501,22.3636),
    ('C-01','九龙湾门店','customer',114.2115,22.3381),
    ('DC-01','观塘分发点','distribution',114.2349,22.2898),
]

# Fingerprints of the original sample pins used by the one-time map update.
ORIGINAL_SAMPLE_COORDINATES = {
    'SUP-01': (114.1683, 22.4508),
    'SUP-02': (114.1990, 22.3978),
    'WH-01':  (114.1348, 22.3577),
    'WH-02':  (114.1093, 22.3682),
    'C-01':   (114.2082, 22.3224),
    'DC-01':  (114.2244, 22.3103),
}
