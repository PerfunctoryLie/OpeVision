"""Three-database traceability. All quantities use the product's base unit."""

import logging
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from typing import Annotated, Callable
from uuid import NAMESPACE_URL, UUID, uuid5

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, StrictInt, model_validator

from . import schema

router = APIRouter(prefix="/api")
log = logging.getLogger(__name__)
_dsn_for: Callable[[str], str] | None = None

# PostgreSQL text columns reject NUL bytes. Reject them at the HTTP boundary.
DatabaseText = Annotated[str, Field(pattern=r"^[^\x00]*$")]


class Receipt(BaseModel):
    request_id: UUID
    sku: DatabaseText
    supplier_id: DatabaseText
    warehouse_id: DatabaseText
    qty: StrictInt = Field(gt=0, le=1_000_000)


class Pick(BaseModel):
    lot_id: DatabaseText = Field(min_length=1, max_length=120)
    qty: StrictInt = Field(gt=0, le=1_000_000)


class Order(BaseModel):
    request_id: UUID
    sku: DatabaseText
    warehouse_id: DatabaseText
    destination_id: DatabaseText
    qty: StrictInt = Field(gt=0, le=1_000_000)
    picks: list[Pick] = Field(default_factory=list, max_length=200)


class Correction(BaseModel):
    request_id: UUID
    qty: StrictInt = Field(gt=0, le=1_000_000)
    revision: StrictInt = Field(gt=0, le=2_147_483_647)
    reason: DatabaseText = Field(min_length=1,max_length=240)


class PickChange(BaseModel):
    pick_version: StrictInt = Field(ge=0)
    picks: list[Pick] = Field(max_length=200)


class Location(BaseModel):
    id: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$", max_length=40)
    name: DatabaseText = Field(min_length=1, max_length=100)
    kind: str = Field(pattern=r"^(supplier|warehouse|customer|distribution)$")
    lon: float | None = Field(default=None, ge=-180, le=180, strict=True, allow_inf_nan=False)
    lat: float | None = Field(default=None, ge=-90, le=90, strict=True, allow_inf_nan=False)

    @model_validator(mode="after")
    def check_input(self):
        self.name = self.name.strip()
        if not self.name:
            raise ValueError("Enter a location name.")
        if (self.lon is None) != (self.lat is None):
            raise ValueError("Supply both longitude and latitude, or leave both empty.")
        return self


def connect(db):
    if _dsn_for is None:
        raise RuntimeError("Database configuration has not been initialized")
    return psycopg.connect(_dsn_for(db), row_factory=dict_row, connect_timeout=3)


def _seed_key(label):
    return uuid5(NAMESPACE_URL, "urn:supplydesk:pilot-sample:v1:" + label)


def initialize(dsn_for):
    from . import stock_control, price_analysis, quote_versions
    global _dsn_for
    _dsn_for = dsn_for
    with connect("supply") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")
        db.execute(schema.SUPPLY)
        db.execute(price_analysis.SCHEMA)
        db.execute(quote_versions.SCHEMA)
        db.execute("""INSERT INTO products VALUES ('SKU-001','保温杯 500 ml','件')
                      ON CONFLICT DO NOTHING""")
        with db.cursor() as cur:
            cur.executemany("INSERT INTO locations VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
                            schema.LOCATIONS)
            cur.execute("""INSERT INTO sample_migrations VALUES ('spread-hk-sample-pins')
                           ON CONFLICT DO NOTHING RETURNING name""")
            if cur.fetchone():
                cur.executemany("""UPDATE locations SET lon=%s, lat=%s
                                WHERE id=%s AND name=%s AND kind=%s AND lon=%s AND lat=%s""",
                                [(lon, lat, site, name, kind, *schema.ORIGINAL_SAMPLE_COORDINATES[site])
                                 for site, name, kind, lon, lat in schema.LOCATIONS
                                 if site in schema.ORIGINAL_SAMPLE_COORDINATES])
        db.execute("""INSERT INTO quotes(supplier_id,sku,unit_price)
                      SELECT s,'SKU-001',price FROM (VALUES ('SUP-01',32.4),('SUP-02',30.8)) v(s,price)
                      WHERE NOT EXISTS(SELECT 1 FROM quote_versions q WHERE q.sku='SKU-001' AND q.supplier_id=s)
                      ON CONFLICT DO NOTHING""")
        quote_versions.initialize(db)
        products = db.execute("SELECT sku FROM products").fetchall()
        locations = db.execute("SELECT id,kind FROM locations").fetchall()
    for name, migrations in (("inventory",schema.INVENTORY), ("sales",schema.SALES)):
        with connect(name) as db:
            db.execute("SELECT pg_advisory_xact_lock(89763441)")
            db.execute(migrations)
            if name=="inventory":
                db.execute(stock_control.SCHEMA)
            else:
                db.execute("""CREATE TABLE IF NOT EXISTS posting_control
                              (id boolean PRIMARY KEY CHECK (id), paused boolean NOT NULL);
                              INSERT INTO posting_control VALUES(true,false) ON CONFLICT DO NOTHING""")
            with db.cursor() as cur:
                cur.executemany("INSERT INTO product_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                [(row["sku"],) for row in products])
                cur.executemany("INSERT INTO warehouse_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                [(row["id"],) for row in locations if row["kind"]=="warehouse"])
                if name=="sales":
                    cur.executemany("INSERT INTO destination_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                    [(row["id"],) for row in locations if row["kind"] in ("customer","distribution")])
                else:
                    cur.executemany("INSERT INTO supplier_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                    [(row["id"],) for row in locations if row["kind"]=="supplier"])
    with connect("supply") as db:
        db.execute("DELETE FROM pending_location_keys WHERE location_id=ANY(%s)",
                   ([row["id"] for row in locations],))
    # These stable request IDs make startup safe to rerun even after a seed order is corrected.
    for index, (supplier, warehouse, qty) in enumerate([
        ("SUP-01","WH-01",15), ("SUP-02","WH-01",110), ("SUP-01","WH-02",40)
    ]):
        _receive(Receipt(request_id=_seed_key("receipt-"+str(index)),sku="SKU-001",
                         supplier_id=supplier,warehouse_id=warehouse,qty=qty))
    for index, (warehouse, destination, qty) in enumerate([
        ("WH-01","C-01",20), ("WH-01","DC-01",5), ("WH-02","DC-01",8)
    ]):
        order_id = _create_order(Order(request_id=_seed_key("order-"+str(index)),sku="SKU-001",
                                      warehouse_id=warehouse,destination_id=destination,qty=qty))
        process_order(order_id)


def _match_request(row, values):
    if any(row[key] != value for key,value in values.items()):
        raise HTTPException(409, "This request ID was already used for different values.")


def _receive(receipt):
    with connect("inventory") as db:
        db.execute("""INSERT INTO lots(request_id,sku,supplier_id,warehouse_id,received_qty,remaining_qty)
                      VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING""",
                   (receipt.request_id,receipt.sku,receipt.supplier_id,receipt.warehouse_id,
                    receipt.qty,receipt.qty))
        row = db.execute("SELECT * FROM lots WHERE request_id=%s",(receipt.request_id,)).fetchone()
        _match_request(row,dict(sku=receipt.sku,supplier_id=receipt.supplier_id,
                                warehouse_id=receipt.warehouse_id,received_qty=receipt.qty))
        return row["receipt_id"]


def validated_picks(sku, warehouse_id, qty, selected):
    picks = [p.model_dump() for p in sorted(selected, key=lambda p:p.lot_id)]
    if picks:
        ids = [p["lot_id"] for p in picks]
        if sum(p["qty"] for p in picks) != qty or len(set(ids)) != len(ids):
            raise HTTPException(422,"Choose distinct lots and allocate exactly the order quantity.")
        with connect("inventory") as inventory:
            count = inventory.execute("""SELECT count(*) AS n FROM lots
                WHERE lot_id=ANY(%s) AND sku=%s AND warehouse_id=%s""",
                (ids, sku, warehouse_id)).fetchone()["n"]
        if count != len(ids):
            raise HTTPException(422,"Every picked lot must belong to the selected product and warehouse.")
    return picks


def _create_order(order):
    picks = validated_picks(order.sku, order.warehouse_id, order.qty, order.picks)
    with connect("sales") as db:
        db.execute("""INSERT INTO orders(request_id,sku,warehouse_id,destination_id,qty,picks)
                      VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING""",
                   (order.request_id,order.sku,order.warehouse_id,order.destination_id,order.qty,Jsonb(picks)))
        row = db.execute("SELECT * FROM orders WHERE request_id=%s",(order.request_id,)).fetchone()
        _match_request(row,dict(sku=order.sku,warehouse_id=order.warehouse_id,
                                destination_id=order.destination_id,initial_qty=order.qty,picks=picks))
        return row["id"]


def _pick_lots(db, event, needed):
    """Select all units or none. A negative need reverses this order's last picks."""
    if needed == 0:
        return []
    if needed > 0 and event["picks"]:
        amounts = {p["lot_id"]:p["qty"] for p in event["picks"]}
        rows = db.execute("""SELECT lot_id,receipt_id,remaining_qty FROM lots
            WHERE lot_id=ANY(%s) AND warehouse_id=%s AND sku=%s FOR UPDATE""",
            (list(amounts),event["warehouse_id"],event["sku"])).fetchall()
        if (len(rows)!=len(amounts) or sum(amounts.values())!=needed
                or any(r["remaining_qty"]<amounts[r["lot_id"]] for r in rows)):
            return None
        return [(r["receipt_id"],amounts[r["lot_id"]]) for r in rows]
    if needed > 0:
        choices = db.execute("""SELECT receipt_id,remaining_qty AS available FROM lots
            WHERE warehouse_id=%s AND sku=%s AND remaining_qty>0
            ORDER BY created_at,receipt_id FOR UPDATE""",
            (event["warehouse_id"],event["sku"])).fetchall()
    else:
        choices = db.execute("""SELECT l.receipt_id,sum(m.shipped_delta) AS available
            FROM lot_movements m JOIN lots l USING(receipt_id) WHERE m.order_id=%s
            GROUP BY l.receipt_id,l.created_at HAVING sum(m.shipped_delta)>0
            ORDER BY l.created_at DESC,l.receipt_id DESC""",(event["id"],)).fetchall()
    remaining = abs(needed)
    picks = []
    for lot in choices:
        units = min(remaining,lot["available"])
        picks.append((lot["receipt_id"],units if needed>0 else -units))
        remaining -= units
        if remaining==0:
            break
    return None if remaining else picks


def _post_to_inventory(event):
    with connect("inventory") as db:
        # Guard the actual stock test and decrement together for this warehouse/product.
        db.execute("SELECT pg_advisory_xact_lock(hashtext(%s),hashtext(%s))",
                   (event["warehouse_id"],event["sku"]))
        key = (event["id"],event["revision"])
        if db.execute("SELECT 1 FROM shipments WHERE order_id=%s AND revision=%s",key).fetchone():
            return True
        shipped = db.execute("""SELECT coalesce(sum(shipped_delta),0) AS qty
                               FROM lot_movements WHERE order_id=%s""",(event["id"],)).fetchone()["qty"]
        picks = _pick_lots(db,event,event["qty"]-shipped)
        if picks is None:
            return False
        db.execute("""INSERT INTO shipments(order_id,revision,sku,warehouse_id,destination_id,target_qty)
                      VALUES (%s,%s,%s,%s,%s,%s)""",
                   (*key,event["sku"],event["warehouse_id"],event["destination_id"],event["qty"]))
        for receipt_id, delta in picks:
            db.execute("UPDATE lots SET remaining_qty=remaining_qty-%s WHERE receipt_id=%s",
                       (delta,receipt_id))
            db.execute("INSERT INTO lot_movements VALUES (%s,%s,%s,%s)",(*key,receipt_id,delta))
    return True


def process_order(order_id):
    """Commit stock first and acknowledge second. The stock-side event key survives crashes."""
    with connect("sales") as db:
        if db.execute("SELECT paused FROM posting_control WHERE id FOR SHARE").fetchone()["paused"]:
            return False
        event = db.execute("""SELECT o.id,o.sku,o.warehouse_id,o.destination_id,
            coalesce(e.override_picks,o.picks) AS picks,e.qty,e.revision
            FROM orders o JOIN order_events e ON o.id=e.order_id AND e.revision=o.revision
            WHERE o.id=%s AND o.status='pending' AND NOT e.posted
            FOR UPDATE OF o,e SKIP LOCKED""",(order_id,)).fetchone()
        if not event:
            return False
        try:
            posted = _post_to_inventory(event)
            reason = None if posted else "shortage"
        except psycopg.OperationalError:
            posted, reason = False, "waiting"
        db.execute("UPDATE orders SET status=%s,reason=%s WHERE id=%s",
                   ("shipped" if posted else "pending",reason,order_id))
        db.execute("""UPDATE order_events SET posted=%s,last_attempt=clock_timestamp()
                      WHERE order_id=%s AND revision=%s""",(posted,order_id,event["revision"]))
    return posted


def process_pending():
    # An unavailable catalog must not prevent already accepted orders from shipping.
    try:
        with connect("supply") as db:
            pending_locations = db.execute("""SELECT l.id,l.kind FROM pending_location_keys p
                JOIN locations l ON l.id=p.location_id ORDER BY p.created_at LIMIT 16""").fetchall()
        for location in pending_locations:
            _sync_location(location)
    except psycopg.OperationalError:
        log.warning("Location key propagation will retry")
    with connect("sales") as db:
        events = db.execute("""SELECT order_id FROM order_events WHERE NOT posted
            ORDER BY last_attempt NULLS FIRST,created_at LIMIT 40""").fetchall()
    return sum(process_order(event["order_id"]) for event in events)


def _sync_location(location):
    registry = {
        "supplier": [("inventory","supplier_keys")],
        "warehouse": [("sales","warehouse_keys"),("inventory","warehouse_keys")],
        "customer": [("sales","destination_keys")],
        "distribution": [("sales","destination_keys")],
    }
    for database, table in registry[location["kind"]]:
        with connect(database) as db:
            statement = psycopg.sql.SQL("INSERT INTO {}(id) VALUES (%s) ON CONFLICT DO NOTHING")
            db.execute(statement.format(psycopg.sql.Identifier(table)), (location["id"],))
    with connect("supply") as db:
        db.execute("DELETE FROM pending_location_keys WHERE location_id=%s", (location["id"],))


@router.post("/locations",status_code=201)
def register_location(location: Location):
    details = location.model_dump()
    with connect("supply") as db:
        inserted = db.execute("""INSERT INTO locations(id,name,kind,lon,lat)
            VALUES (%(id)s,%(name)s,%(kind)s,%(lon)s,%(lat)s) ON CONFLICT(id) DO NOTHING
            RETURNING id""",details).fetchone()
        if inserted:
            db.execute("INSERT INTO pending_location_keys(location_id) VALUES (%s)",(location.id,))
        else:
            saved = db.execute("SELECT * FROM locations WHERE id=%s",(location.id,)).fetchone()
            if any(saved[key] != value for key,value in details.items()):
                raise HTTPException(409,"This location ID already belongs to a different location.")
    try:
        _sync_location(details)
    except psycopg.OperationalError:
        raise HTTPException(503,"Location recorded, but its keys are awaiting synchronization. Retry the same values.")
    return {"id":location.id}


@router.post("/receipts",status_code=201)
def receive(receipt: Receipt):
    try:
        receipt_id = _receive(receipt)
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(422,"Unknown product, supplier or warehouse.")
    # The durable receipt has already committed. Background processing can also retry later.
    try:
        process_pending()
    except psycopg.OperationalError:
        log.warning("Sales database unavailable during receipt processing")
    return {"id":receipt_id}


@router.post("/orders",status_code=201)
def sell(order: Order):
    try:
        order_id = _create_order(order)
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(422,"Unknown product, warehouse or destination.")
    process_order(order_id)
    return {"id":order_id}


@router.post("/orders/{order_id}/correct")
def correct(order_id: DatabaseText, correction: Correction):
    note = correction.reason.strip()
    if not note:
        raise HTTPException(422,"Enter a correction reason.")
    with connect("sales") as db:
        row = db.execute("SELECT * FROM orders WHERE id=%s FOR UPDATE",(order_id,)).fetchone()
        if row is None:
            raise HTTPException(404,"Order not found.")
        intent = dict(order_id=order_id,base_revision=correction.revision,qty=correction.qty,note=note)
        # Claim the retry key before mutating the order. Concurrent duplicate requests serialize.
        inserted = db.execute("""INSERT INTO corrections(request_id,order_id,base_revision,qty,note)
             VALUES (%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING RETURNING request_id""",
             (correction.request_id,order_id,correction.revision,correction.qty,note)).fetchone()
        if not inserted:
            saved = db.execute("SELECT * FROM corrections WHERE request_id=%s",(correction.request_id,)).fetchone()
            _match_request(saved,intent)
        else:
            if row["revision"]!=correction.revision or row["status"]!="shipped":
                raise HTTPException(409,"Order changed or is awaiting stock. Refresh first.")
            if correction.qty>=row["qty"]:
                raise HTTPException(422,"Enter a lower shipped quantity for a return to the source lots.")
            db.execute("UPDATE orders SET qty=%s,correction_note=%s WHERE id=%s",
                       (correction.qty,note,order_id))
    process_order(order_id)
    return {"id":order_id}


@router.put("/orders/{order_id}/picks")
def change_picks(order_id: DatabaseText, change: PickChange):
    with connect("sales") as db:
        row = db.execute("""SELECT o.sku,o.warehouse_id,o.qty,o.status,o.revision,o.picks,
            e.override_picks,e.pick_version FROM orders o JOIN order_events e
            ON (o.id,o.revision)=(e.order_id,e.revision) WHERE o.id=%s FOR UPDATE OF o,e""",
            (order_id,)).fetchone()
        if row is None:
            raise HTTPException(404, "Order not found.")
        selected = validated_picks(row["sku"], row["warehouse_id"], row["qty"], change.picks)
        if row["pick_version"] == change.pick_version + 1 and row["override_picks"] == selected:
            return {"id":order_id}
        if (row["pick_version"] != change.pick_version or row["revision"] != 1
                or row["status"] != "pending" or not row["picks"]):
            raise HTTPException(409, "订单或拣货方案已变更，请刷新。 / Order or picks changed. Refresh first.")
        # The sales row lock serializes this edit with posting. Inventory may have
        # committed a shipment before the sales acknowledgment was interrupted.
        with connect("inventory") as inventory:
            if inventory.execute("SELECT 1 FROM shipments WHERE order_id=%s", (order_id,)).fetchone():
                raise HTTPException(409, "库存已出库，请刷新回执。 / Shipment already posted.")
        db.execute("""UPDATE order_events SET override_picks=%s,pick_version=pick_version+1
            WHERE order_id=%s AND revision=1""", (Jsonb(selected), order_id))
    process_order(order_id)
    return {"id":order_id}


def read_allocations(db):
    return db.execute("""SELECT m.order_id,l.lot_id,l.receipt_id,l.sku,l.supplier_id,
        l.warehouse_id,s.destination_id,sum(m.shipped_delta)::bigint AS qty
        FROM lot_movements m JOIN lots l USING(receipt_id)
        JOIN shipments s ON (s.order_id,s.revision)=(m.order_id,m.revision)
        GROUP BY m.order_id,l.receipt_id,l.lot_id,l.sku,l.supplier_id,l.warehouse_id,s.destination_id
        HAVING sum(m.shipped_delta)>0 ORDER BY m.order_id,l.receipt_id""").fetchall()


def warehouse_balances(products, locations, lots):
    stock = defaultdict(int)
    for lot in lots:
        stock[(lot["sku"], lot["warehouse_id"])] += lot["remaining_qty"]
    return [dict(sku=p["sku"], warehouse_id=loc["id"], qty=stock[(p["sku"], loc["id"])])
            for p in products for loc in locations if loc["kind"] == "warehouse"]


@contextmanager
def business_snapshot(sources=("supply", "sales", "inventory"), *, inventory_catalog=False):
    # Hold the catalog and sales records stable until the inventory snapshot is captured.
    # EXCLUSIVE also waits for any posting worker that already took SELECT FOR UPDATE.
    with ExitStack() as stack:
        supply = sales = inventory = None
        if "supply" in sources or (inventory_catalog and "inventory" in sources):
            supply = stack.enter_context(connect("supply"))
            if "supply" in sources:
                supply.execute("LOCK TABLE products,locations,quotes,pending_location_keys IN SHARE MODE")
            else:
                supply.execute("LOCK TABLE products,locations,pending_location_keys IN SHARE MODE")
        if "sales" in sources:
            sales = stack.enter_context(connect("sales"))
            sales.execute("LOCK TABLE orders IN EXCLUSIVE MODE")
            sales.execute("LOCK TABLE order_events,corrections IN SHARE MODE")
        if "inventory" in sources:
            inventory = stack.enter_context(connect("inventory"))
            inventory.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        yield supply, sales, inventory


def read_state(sources=("supply","sales","inventory")):
    """Read only the selected local sources, holding their snapshots consistently."""
    from . import price_analysis, quote_versions
    products, locations, quotes, orders, revisions, lots, allocations, balances = [], [], [], [], [], [], [], []
    extra = {}
    paused = None
    if "supply" in sources:
        with connect("supply") as db:
            quote_versions.refresh_dates(db)
    with business_snapshot(sources) as (supply, sales, inventory):
        if supply is not None:
            extra = price_analysis.read_inputs(supply)
            extra["quote_version_terms"] = quote_versions.public_terms(supply)
            products = supply.execute("SELECT sku,name,unit FROM products ORDER BY sku").fetchall()
            locations = supply.execute("""SELECT * FROM locations l WHERE NOT EXISTS
                (SELECT 1 FROM pending_location_keys p WHERE p.location_id=l.id) ORDER BY id""").fetchall()
            quotes = supply.execute("""SELECT supplier_id,sku,unit_price::float8,unit_price::text AS unit_price_exact,currency
                                   FROM quotes ORDER BY sku,supplier_id""").fetchall()
        if sales is not None:
            paused = sales.execute("SELECT paused FROM posting_control WHERE id").fetchone()["paused"]
            orders = sales.execute("""SELECT o.id,o.sku,o.warehouse_id,o.destination_id,o.qty,o.status,o.reason,
                o.initial_qty,o.revision,o.created_at,coalesce(e.override_picks,o.picks) AS picks,e.pick_version
                FROM orders o JOIN order_events e ON (o.id,1)=(e.order_id,e.revision)
                ORDER BY o.created_at DESC,o.id""").fetchall()
            revisions = sales.execute("""SELECT order_id,revision,qty,note,posted,created_at FROM order_events
                                       ORDER BY created_at DESC,order_id""").fetchall()
        if inventory is not None:
            lots = inventory.execute("""SELECT lot_id,receipt_id,sku,supplier_id,warehouse_id,
                received_qty,remaining_qty,created_at FROM lots ORDER BY created_at DESC,receipt_id""").fetchall()
            allocations = read_allocations(inventory)
            if supply is None:
                keys = inventory.execute("SELECT id AS sku FROM product_keys ORDER BY id").fetchall()
                warehouses = inventory.execute("SELECT id,'warehouse' AS kind FROM warehouse_keys ORDER BY id").fetchall()
                balances = warehouse_balances(keys, warehouses, lots)
            else:
                balances = warehouse_balances(products, locations, lots)
    quantities = defaultdict(int)
    if "inventory" in sources:
        for row in allocations:
            quantities[row["order_id"]] += row["qty"]
    else:
        # The selected sales ledger retains the last acknowledgment even when
        # inventory is hidden, unavailable or supplied by another system.
        last_posted = {}
        for row in revisions:
            if row["posted"] and row["revision"] > last_posted.get(row["order_id"], 0):
                quantities[row["order_id"]] = row["qty"]
                last_posted[row["order_id"]] = row["revision"]
    for order in orders:
        order["shipped_qty"] = quantities[order["id"]]
        order["created_at"] = order["created_at"].isoformat()
    for row in revisions:
        row["created_at"] = row["created_at"].isoformat()
    receipts = []
    for lot in lots:
        lot["created_at"] = lot["created_at"].isoformat()
        receipts.append(dict(id=lot["receipt_id"],lot_id=lot["lot_id"],sku=lot["sku"],
                             supplier_id=lot["supplier_id"],warehouse_id=lot["warehouse_id"],
                             qty=lot["received_qty"],created_at=lot["created_at"]))
    return dict(products=products,locations=locations,quotes=quotes,receipts=receipts,lots=lots,
                orders=orders,allocations=allocations,balances=balances,revisions=revisions,posting_paused=paused,**extra)
