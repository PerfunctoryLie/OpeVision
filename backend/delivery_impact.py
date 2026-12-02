"""Compare confirmed customer obligations against dated receipts, then record the reviewed amendment."""
import hashlib
import json
from collections import defaultdict, deque
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from fastapi.encoders import jsonable_encoder
from psycopg.types.json import Jsonb
from pydantic import Field, model_validator

from . import connections, decision_records, decision_settings, domain

router = APIRouter(prefix="/api/decision/impact", dependencies=[Depends(decision_records.writable_target)])
HK = timezone(timedelta(hours=8))


class Scenario(decision_records.Draft):
    kind: Literal["eta", "outage"]
    binding: str = Field(min_length=1,max_length=170)
    purchase_id: UUID | None = None
    proposed_date: date | None = None
    supplier_id: decision_records.Id | None = None
    weeks: int = Field(default=3,ge=1,le=104,strict=True)
    handling: Literal["delay","remove"] = "delay"
    evidence: str = Field(default="",max_length=1800)

    @model_validator(mode="after")
    def check(self):
        if self.kind == "eta" and not (self.purchase_id and self.proposed_date):
            raise ValueError("Select a purchase line and proposed delivery date")
        if self.kind == "outage" and not self.supplier_id:
            raise ValueError("Select the disrupted supplier")
        return self


class Confirmation(Scenario):
    kind: Literal["eta"]
    request_id: UUID
    token: str = Field(pattern="^[a-f0-9]{64}$")


def coverage(orders, receipts, on_hand, today):
    """Reserve available and future supply FIFO by due date for each open order."""
    arrivals = defaultdict(int)
    arrivals[today] = on_hand
    for po in receipts:
        expected = po["expected_date"]
        if expected is None:
            continue
        qty = po.get("open_qty") or 0
        if not qty > 0:
            continue
        if expected < today:
            arrivals[today] += qty
        else:
            arrivals[expected] += qty
    supply = deque([day, qty] for day, qty in sorted(arrivals.items()) if qty)
    result = {}
    for order in sorted(orders, key=lambda o: (o["need_date"],o["created_at"],o["id"])):
        due = max(today, order["need_date"])
        remaining = order["open_qty"]
        missing = remaining
        ready = None
        while remaining and supply:
            day, qty = supply[0]
            taken = min(qty,remaining)
            remaining -= taken
            if day <= due:
                missing -= taken
            if not remaining:
                ready = day
            if taken == qty:
                supply.popleft()
            else:
                supply[0][1] -= taken
        result[order["id"]] = (missing,ready)
    return result


def overdue_in_transit_qty(receipts, today):
    """Return total open_qty of dated in-transit receipts overdue as of today."""
    total = 0
    for po in receipts:
        expected = po.get("expected_date")
        if expected is not None and expected < today:
            qty = po.get("open_qty") or 0
            if qty > 0:
                total += qty
    return total


def make_report(request, today, purchases, orders, stocks):
    revised = {}
    if request.kind == "eta":
        po = next((p for p in purchases if p["id"] == request.purchase_id),None)
        if not po or not po["open_qty"]:
            raise HTTPException(409, "采购行已收齐或不可用，请刷新。 / Refresh the open PO lines.")
        if po["expected_date"] == request.proposed_date or request.proposed_date < today:
            raise HTTPException(422, "请输入不同于原交期且不早于今天的确认到货日。 / Choose a different confirmed ETA on or after today.")
        revised[po["id"]] = request.proposed_date
    else:
        end = today + timedelta(weeks=request.weeks)
        for po in purchases:
            if po["supplier_id"] == request.supplier_id and po["open_qty"] and today <= po["expected_date"] < end:
                revised[po["id"]] = po["expected_date"] + timedelta(weeks=request.weeks) if request.handling=="delay" else None

    po_by_pair, orders_by_pair = defaultdict(list),defaultdict(list)
    changes = []
    for po in purchases:
        pair = po["sku"], po["warehouse_id"]
        po_by_pair[pair].append(po)
        if po["id"] in revised:
            changes.append({k:po[k] for k in ("id","po_number","line_number","sku","warehouse_id","supplier_id","open_qty","expected_date","version")}
                           | {"new_date":revised[po["id"]]})
    for order in orders:
        orders_by_pair[order["sku"],order["warehouse_id"]].append(order)
    changed_pairs = sorted({(p["sku"],p["warehouse_id"]) for p in changes})
    affected, transfers = [], []
    for sku, warehouse in changed_pairs:
        pair = sku, warehouse
        lines = po_by_pair[pair]
        proposed = [p | {"expected_date":revised.get(p["id"],p["expected_date"])} for p in lines]
        before = coverage(orders_by_pair[pair],lines,stocks.get(pair,0),today)
        after = coverage(orders_by_pair[pair],proposed,stocks.get(pair,0),today)
        for order in orders_by_pair[pair]:
            old_missing, old_ready = before[order["id"]]
            new_missing, new_ready = after[order["id"]]
            # A change inside the available slack still meets the same customer commitment.
            due = max(today,order["need_date"])
            old_delivery = max(old_ready,due) if old_ready is not None else None
            new_delivery = max(new_ready,due) if new_ready is not None else None
            if old_missing == new_missing and old_delivery == new_delivery:
                continue
            worse = new_missing > old_missing or (old_delivery is not None and (new_delivery is None or new_delivery > old_delivery))
            affected.append({k:order[k] for k in ("id","sku","warehouse_id","destination_id","open_qty","need_date","assumed_due")}
                | {"before_gap":old_missing,"after_gap":new_missing,"added_gap":max(0,new_missing-old_missing),
                   "before_ready":old_ready,"after_ready":new_ready,"worse":worse})
    # Each donor appears once per SKU. Cover all its known open demand before offering physical stock for review.
    risky_skus = {a["sku"] for a in affected if a["worse"]}
    for (sku,warehouse),stock in sorted(stocks.items()):
        if sku not in risky_skus or (sku,warehouse) in changed_pairs:
            continue
        reserved = sum(o["open_qty"] for o in orders_by_pair[sku,warehouse])
        if stock > reserved:
            transfers.append({"sku":sku,"warehouse_id":warehouse,"stock":stock,"open_orders":reserved,"available":stock-reserved})
    affected.sort(key=lambda a:(not a["worse"],a["need_date"],a["id"]))
    return jsonable_encoder({"kind":request.kind,"as_of":today,"evidence":request.evidence.strip(),
        "supplier_id":request.supplier_id if request.kind=="outage" else changes[0]["supplier_id"],
        "weeks":request.weeks if request.kind=="outage" else None,"changes":changes,"orders":affected,"transfers":transfers,
        "overdue_in_transit_qty":overdue_in_transit_qty(purchases, today)})


def read_inputs(sales, inventory, due_dates, request, today):
    if request.kind == "eta":
        condition, params = "WHERE p.id=%s",(request.purchase_id,)
    else:
        condition, params = "WHERE p.supplier_id=%s",(request.supplier_id,)
    skus = [r["sku"] for r in inventory.execute("SELECT DISTINCT p.sku FROM purchase_lines p "+condition,params)]
    purchases = inventory.execute("""
        SELECT p.id,p.po_number,p.line_number,p.sku,p.warehouse_id,p.supplier_id,
               coalesce(a.version,0) AS version,coalesce(a.expected_date,p.expected_date) AS expected_date,
               CASE WHEN a.version IS NULL THEN p.unit_price ELSE a.unit_price END AS unit_price,
               CASE WHEN a.version IS NULL THEN p.currency ELSE a.currency END AS currency,
               greatest(0,p.qty-coalesce(r.received,0)) AS open_qty
        FROM purchase_lines p
        LEFT JOIN LATERAL (SELECT * FROM purchase_amendments WHERE purchase_id=p.id ORDER BY version DESC LIMIT 1) a ON true
        LEFT JOIN LATERAL (SELECT sum(qty) AS received FROM po_receipts WHERE purchase_id=p.id) r ON true
        WHERE p.sku=ANY(%s) ORDER BY p.id""",(skus,)).fetchall()
    stocks = {(r["sku"],r["warehouse_id"]):r["qty"] for r in inventory.execute("""
        SELECT sku,warehouse_id,sum(remaining_qty) AS qty FROM lots WHERE sku=ANY(%s) GROUP BY sku,warehouse_id""",(skus,))}
    shipped = {r["order_id"]: r["qty"] for r in inventory.execute("""SELECT m.order_id,sum(m.shipped_delta) AS qty
        FROM lot_movements m JOIN lots l USING(receipt_id) WHERE l.sku=ANY(%s) GROUP BY m.order_id""",(skus,))}
    open_orders = []
    for o in sales.execute("""SELECT id,sku,warehouse_id,destination_id,created_at,qty
                              FROM orders WHERE sku=ANY(%s)""",(skus,)):
        qty = o["qty"] - shipped.get(o["id"],0)
        if qty <= 0:
            continue
        raw = due_dates.get(o["id"])
        try:
            need = date.fromisoformat(raw) if raw else today
        except (ValueError,TypeError):
            raw, need = None,today
        # Preserve priority of backlogged orders, including orders with no recorded due date.
        priority = o["created_at"].astimezone(HK).date() if not raw else need
        open_orders.append(o | {"open_qty":qty,"need_date":priority,"assumed_due":not raw})
    return purchases,open_orders,stocks


def evaluate(request, confirm=False):
    today = datetime.now(HK).date()
    with connections.settings_io:
        settings = decision_settings.load(decision_settings.settings_path("planning",request.binding))["settings"]
        with domain.connect("sales") as sales, domain.connect("inventory") as db:
            sales.execute("LOCK TABLE orders IN EXCLUSIVE MODE")
            if confirm:
                # Match normal write order: an amendment locks its PO, receiving locks lots before linking receipts.
                db.execute("LOCK TABLE purchase_lines,lots,po_receipts,purchase_amendments IN EXCLUSIVE MODE")
                existing = db.execute("SELECT * FROM delivery_impact_events WHERE request_id=%s",(request.request_id,)).fetchone()
                if existing:
                    changed = existing["report"]["changes"][0]
                    if (existing["preview_token"]!=request.token or existing["binding"]!=request.binding or
                        str(request.purchase_id)!=changed["id"] or request.proposed_date.isoformat()!=changed["new_date"]
                        or request.evidence.strip()!=existing["report"]["evidence"]):
                        raise HTTPException(409,"确认编号已用于其他变更。 / Confirmation ID already used.")
                    return {"report":existing["report"],"version":existing["version"]}
            else:
                db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            purchases,orders,stocks = read_inputs(sales,db,settings.get("dueDates",{}),request,today)
            report = make_report(request,today,purchases,orders,stocks)
            token = hashlib.sha256(json.dumps([request.binding,report],sort_keys=True).encode()).hexdigest()
            if not confirm:
                return {"report":report,"token":token}
            if token!=request.token:
                raise HTTPException(409,"到货、订单、库存或交期已变化，请重新预览。 / Inputs changed. Preview again.")
            po = next(p for p in purchases if p["id"]==request.purchase_id)
            version = po["version"]+1
            db.execute("""INSERT INTO purchase_amendments(purchase_id,version,expected_date,unit_price,currency)
                          VALUES (%s,%s,%s,%s,%s)""",(po["id"],version,request.proposed_date,po["unit_price"],po["currency"]))
            db.execute("""INSERT INTO delivery_impact_events(request_id,purchase_id,version,preview_token,binding,report)
                          VALUES (%s,%s,%s,%s,%s,%s)""",(request.request_id,po["id"],version,token,request.binding,Jsonb(report)))
            return {"report":report,"version":version}


@router.post("/preview")
def preview(request:Scenario):
    return evaluate(request)


@router.post("/confirm")
def confirm(request:Confirmation):
    return evaluate(request,True)


@router.get("/history")
def history(sku:decision_records.Id):
    with domain.connect("inventory") as db:
        return {"events":db.execute("""SELECT e.request_id,e.created_at,e.version,e.report
            FROM delivery_impact_events e JOIN purchase_lines p ON p.id=e.purchase_id
            WHERE p.sku=%s ORDER BY e.created_at DESC""",(sku,)).fetchall()}
