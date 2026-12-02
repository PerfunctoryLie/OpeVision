"""Physical stock counts and a lot-level inventory audit trail."""
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import connections, domain

router = APIRouter(prefix="/api/stock")

SCHEMA = """
ALTER TABLE lots ADD COLUMN IF NOT EXISTS count_delta integer NOT NULL DEFAULT 0;
ALTER TABLE lots DROP CONSTRAINT IF EXISTS lots_check;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lots'::regclass AND conname='lots_counted_balance') THEN
   ALTER TABLE lots ADD CONSTRAINT lots_counted_balance CHECK
     (remaining_qty BETWEEN 0 AND received_qty::bigint + count_delta);
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS stock_counts (
    request_id uuid PRIMARY KEY, receipt_id text NOT NULL REFERENCES lots,
    previous_qty integer NOT NULL, counted_qty integer NOT NULL, note text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
"""


class Count(BaseModel):
    request_id: UUID
    lot_id: domain.DatabaseText = Field(max_length=120)
    # Corrections can return units after a surplus count, so the saved lot
    # balance can exceed the limit on a single submitted physical count.
    previous_qty: int = Field(ge=0, le=2_147_483_647, strict=True)
    counted_qty: int = Field(ge=0, le=1_000_000, strict=True)
    note: domain.DatabaseText = Field(min_length=1, max_length=120)


@router.post("/counts", dependencies=[Depends(connections.require_local)])
def count_stock(change: Count):
    with domain.connect("inventory") as db:
        lot = db.execute("SELECT * FROM lots WHERE lot_id=%s", (change.lot_id,)).fetchone()
        if not lot:
            raise HTTPException(404, "Unknown lot")
        db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 19))", (str(change.request_id),))
        db.execute("SELECT pg_advisory_xact_lock(hashtext(%s),hashtext(%s))", (lot["warehouse_id"],lot["sku"]))
        existing = db.execute("SELECT * FROM stock_counts WHERE request_id=%s", (change.request_id,)).fetchone()
        draft = (lot["receipt_id"], change.previous_qty, change.counted_qty, change.note.strip())
        if not draft[-1]:
            raise HTTPException(422, "请填写盘点原因 / A reason is required")
        if existing:
            if tuple(existing[k] for k in ("receipt_id","previous_qty","counted_qty","note")) != draft:
                raise HTTPException(409, "This request was already used for a different count")
        else:
            updated = db.execute("""UPDATE lots SET count_delta=count_delta+(%s-remaining_qty),remaining_qty=%s
                                WHERE receipt_id=%s AND remaining_qty=%s RETURNING remaining_qty""",
                                (change.counted_qty,change.counted_qty,lot["receipt_id"],change.previous_qty)).fetchone()
            if not updated:
                raise HTTPException(409, "库存已变动，请刷新后重新盘点 / Balance changed, refresh before recounting")
            db.execute("INSERT INTO stock_counts(request_id,receipt_id,previous_qty,counted_qty,note) VALUES (%s,%s,%s,%s,%s)",
                       (change.request_id,*draft))
    return {"lot_id":change.lot_id,"qty":change.counted_qty}


@router.get("/ledger")
def ledger(sku: str, sales_scope: str | None = None, inventory_scope: str | None = None):
    settings = connections.load()
    for source, expected in (("sales",sales_scope),("inventory",inventory_scope)):
        row = settings.get(source, {})
        if expected is not None and (row.get("removed") or connections.scope_id(source,row) != expected):
            raise HTTPException(409, "销售或库存来源已变更，请刷新。 / Ledger source changed. Refresh first.")
    binding = settings.get("inventory", {})
    if binding.get("mode") == "api" or binding.get("removed"):
        return {"available":False, "rows":[]}
    with domain.connect("inventory") as db:
        rows = db.execute("""WITH events AS (
          SELECT created_at, warehouse_id, lot_id, receipt_id AS event_id, 'receipt' AS kind,
                 received_qty AS delta, '' AS note, '' AS order_id FROM lots WHERE sku=%s
          UNION ALL SELECT s.created_at, l.warehouse_id, l.lot_id, s.order_id||'-R'||s.revision,
                 CASE WHEN m.shipped_delta>0 THEN 'shipment' ELSE 'correction' END,
                 -m.shipped_delta,'',s.order_id FROM shipments s JOIN lot_movements m USING(order_id,revision)
                 JOIN lots l USING(receipt_id) WHERE l.sku=%s
          UNION ALL SELECT c.created_at,l.warehouse_id,l.lot_id,c.request_id::text,'count',
                 c.counted_qty-c.previous_qty,c.note,'' FROM stock_counts c JOIN lots l USING(receipt_id) WHERE l.sku=%s
        ) SELECT *, sum(delta) OVER (PARTITION BY warehouse_id ORDER BY created_at,event_id,lot_id ROWS UNBOUNDED PRECEDING) AS balance
          FROM events ORDER BY created_at DESC,event_id DESC,lot_id DESC""",(sku,sku,sku)).fetchall()
    return {"available":True, "rows":rows}


class PostingMode(BaseModel):
    paused: bool


@router.put("/posting", dependencies=[Depends(connections.require_local)])
def posting_mode(mode: PostingMode):
    with domain.connect("sales") as db:
        db.execute("UPDATE posting_control SET paused=%s WHERE id", (mode.paused,))
    if not mode.paused:
        domain.process_pending()
    return {"paused":mode.paused}


@router.post("/retry/{order_id}", dependencies=[Depends(connections.require_local)])
def retry(order_id: str):
    domain.process_order(order_id)
    with domain.connect("sales") as db:
        order = db.execute("SELECT id,status,reason FROM orders WHERE id=%s",(order_id,)).fetchone()
    if not order:
        raise HTTPException(404, "Unknown order")
    return order
