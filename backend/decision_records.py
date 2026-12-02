"""Purchasing, three-way matching and valuation of actual shipped lots."""
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StringConstraints, model_validator
from starlette.concurrency import run_in_threadpool

from . import connections, domain, writeback

router = APIRouter(prefix="/api/decision/records")
INVENTORY_SCHEMA = """
CREATE TABLE IF NOT EXISTS purchase_lines (
    id uuid PRIMARY KEY, po_number text NOT NULL, line_number integer NOT NULL,
    sku text NOT NULL REFERENCES product_keys, supplier_id text NOT NULL REFERENCES supplier_keys,
    warehouse_id text NOT NULL REFERENCES warehouse_keys, expected_date date NOT NULL,
    qty integer NOT NULL CHECK(qty>0), unit_price numeric(16,4), currency text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(supplier_id,po_number,line_number), CHECK((unit_price IS NULL)=(currency IS NULL))
);
CREATE TABLE IF NOT EXISTS po_receipts (
    id uuid PRIMARY KEY, purchase_id uuid NOT NULL REFERENCES purchase_lines,
    receipt_id text NOT NULL REFERENCES lots, qty integer NOT NULL CHECK(qty>0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS purchase_amendments (
    purchase_id uuid NOT NULL REFERENCES purchase_lines, version integer NOT NULL,
    expected_date date NOT NULL, unit_price numeric(16,4), currency text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(purchase_id,version)
);
CREATE INDEX IF NOT EXISTS po_receipts_by_lot ON po_receipts(receipt_id);
CREATE TABLE IF NOT EXISTS delivery_impact_events (
    request_id uuid PRIMARY KEY, purchase_id uuid NOT NULL REFERENCES purchase_lines,
    version integer NOT NULL, preview_token text NOT NULL, binding text NOT NULL,
    report jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY(purchase_id,version) REFERENCES purchase_amendments(purchase_id,version)
);
CREATE TABLE IF NOT EXISTS invoice_lines (
    id uuid PRIMARY KEY, purchase_id uuid NOT NULL REFERENCES purchase_lines,
    supplier_id text NOT NULL REFERENCES supplier_keys, invoice_number text NOT NULL,
    line_number integer NOT NULL, qty integer NOT NULL CHECK(qty>0),
    unit_price numeric(16,4) NOT NULL, currency text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(supplier_id,invoice_number,line_number)
);
CREATE TABLE IF NOT EXISTS lot_costs (
    receipt_id text PRIMARY KEY REFERENCES lots, unit_price numeric(16,4) NOT NULL,
    currency text NOT NULL, version integer NOT NULL
);
"""
SALES_SCHEMA = """
CREATE TABLE IF NOT EXISTS sale_prices (
    order_id text PRIMARY KEY REFERENCES orders(id), unit_price numeric(16,4) NOT NULL,
    currency text NOT NULL, version integer NOT NULL
);
"""


def initialize():
    for source, schema in (("inventory", INVENTORY_SCHEMA), ("sales", SALES_SCHEMA)):
        with domain.connect(source) as db:
            db.execute("SELECT pg_advisory_xact_lock(89763441)")
            db.execute(schema)


Id = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120, pattern=r"^[^\x00]+$")]
Currency = Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[A-Z]{3}$")]
Quantity = Annotated[StrictInt, Field(gt=0, le=1_000_000)]
Money = Annotated[Decimal, Field(ge=0, max_digits=16, decimal_places=4, allow_inf_nan=False)]


class Draft(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Purchase(Draft):
    request_id: UUID
    po_number: Id
    line_number: Quantity
    sku: Id
    supplier_id: Id
    warehouse_id: Id
    expected_date: date
    qty: Quantity
    unit_price: Money | None = None
    currency: Currency | None = None

    @model_validator(mode="after")
    def money_pair(self):
        if (self.unit_price is None) != (self.currency is None):
            raise ValueError("Enter both the PO price and its currency.")
        return self


class ReceiptLink(Draft):
    request_id: UUID
    purchase_id: UUID
    receipt_id: Id
    qty: Quantity


class Amendment(Draft):
    version: Annotated[StrictInt, Field(ge=0, le=2_147_483_646)]
    expected_date: date
    unit_price: Money | None
    currency: Currency | None

    @model_validator(mode="after")
    def money_pair(self):
        if (self.unit_price is None) != (self.currency is None):
            raise ValueError("Enter both the PO price and its currency.")
        return self


class ReceivePurchase(Draft):
    request_id: UUID
    purchase_id: UUID
    qty: Quantity


class Invoice(Draft):
    request_id: UUID
    purchase_id: UUID
    invoice_number: Id
    line_number: Quantity
    qty: Quantity
    unit_price: Money
    currency: Currency


class Price(Draft):
    unit_price: Money
    currency: Currency
    version: Annotated[StrictInt, Field(ge=0, le=2_147_483_646)]


async def writable_target(x_supplydesk_target: Annotated[str | None, Header()] = None):
    async with connections.change_lock:
        settings = connections.load()
        if connections.is_remote(settings) or x_supplydesk_target != writeback.target_signature(settings):
            raise HTTPException(409, "请刷新本机台账核对数据源。 / Refresh the local ledger and verify the source.")
        yield


def existing_request(db, table, draft):
    # Commands sharing a request ID serialize before checking the saved payload.
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,37))", (str(draft.request_id),))
    row = db.execute(f"SELECT * FROM {table} WHERE id=%s", (draft.request_id,)).fetchone()
    if row:
        domain._match_request(row, draft.model_dump(exclude={"request_id"}))
    return row


@router.post("/purchases", dependencies=[Depends(writable_target)])
def add_purchase(draft: Purchase):
    with domain.connect("inventory") as db:
        if not existing_request(db, "purchase_lines", draft):
            for table, key in (("product_keys", draft.sku), ("warehouse_keys", draft.warehouse_id),
                               ("supplier_keys", draft.supplier_id)):
                if not db.execute(f"SELECT 1 FROM {table} WHERE id=%s", (key,)).fetchone():
                    raise HTTPException(422, "无效的商品、供应商或仓库。 / Unknown product, supplier or warehouse.")
            result = db.execute("""INSERT INTO purchase_lines
                (id,po_number,line_number,sku,supplier_id,warehouse_id,expected_date,qty,unit_price,currency)
                VALUES (%(request_id)s,%(po_number)s,%(line_number)s,%(sku)s,%(supplier_id)s,
                        %(warehouse_id)s,%(expected_date)s,%(qty)s,%(unit_price)s,%(currency)s)
                ON CONFLICT(supplier_id,po_number,line_number) DO NOTHING RETURNING id""", draft.model_dump())
            if not result.fetchone():
                raise HTTPException(409, "采购单行号重复。 / This supplier's PO line already exists.")
    return {"id": draft.request_id}


@router.put("/purchases/{purchase_id}", dependencies=[Depends(writable_target)])
def amend_purchase(purchase_id: UUID, draft: Amendment):
    with domain.connect("inventory") as db:
        po = db.execute("SELECT * FROM purchase_lines WHERE id=%s FOR UPDATE", (purchase_id,)).fetchone()
        if not po:
            raise HTTPException(404, "找不到采购行。 / Unknown purchase line.")
        latest = db.execute("""SELECT * FROM purchase_amendments WHERE purchase_id=%s
                               ORDER BY version DESC LIMIT 1""", (purchase_id,)).fetchone()
        saved = latest or po
        version = latest["version"] if latest else 0
        values = draft.model_dump(exclude={"version"})
        if all(saved[k] == v for k, v in values.items()):
            return {"version": version}
        if draft.version != version:
            raise HTTPException(409, "采购行已变更，请刷新。 / Purchase line changed. Refresh to review.")
        db.execute("""INSERT INTO purchase_amendments(purchase_id,version,expected_date,unit_price,currency)
            VALUES (%(id)s,%(new_version)s,%(expected_date)s,%(unit_price)s,%(currency)s)""",
            {**values, "id":purchase_id, "new_version":version+1})
        return {"version": version+1}


@router.post("/receipt-links", dependencies=[Depends(writable_target)])
def link_receipt(draft: ReceiptLink):
    with domain.connect("inventory") as db:
        if not existing_request(db, "po_receipts", draft):
            po = db.execute("SELECT * FROM purchase_lines WHERE id=%s", (draft.purchase_id,)).fetchone()
            lot = db.execute("SELECT * FROM lots WHERE receipt_id=%s FOR UPDATE", (draft.receipt_id,)).fetchone()
            if not po or not lot:
                raise HTTPException(404, "找不到采购行或实际收货。 / Unknown purchase line or receipt.")
            if any(po[k] != lot[k] for k in ("supplier_id", "sku", "warehouse_id")):
                raise HTTPException(422, "收货的供应商、仓库和 SKU 须与采购行一致。 / Supplier, warehouse and SKU must match.")
            used = db.execute("SELECT coalesce(sum(qty),0) AS n FROM po_receipts WHERE receipt_id=%s",
                              (draft.receipt_id,)).fetchone()["n"]
            if used + draft.qty > lot["received_qty"]:
                raise HTTPException(409, "关联量超过可分配的实收量。 / Allocation exceeds the unlinked receipt quantity.")
            db.execute("""INSERT INTO po_receipts(id,purchase_id,receipt_id,qty)
                          VALUES (%(request_id)s,%(purchase_id)s,%(receipt_id)s,%(qty)s)""", draft.model_dump())
    return {"id": draft.request_id}


@router.post("/receipts", dependencies=[Depends(writable_target)])
def receive_purchase(draft: ReceivePurchase):
    # A purchase receipt posts once, with both the stock and reduction in transit visible together.
    with domain.connect("inventory") as db:
        saved = existing_request(db, "po_receipts", draft)
        if saved:
            lot = db.execute("SELECT request_id FROM lots WHERE receipt_id=%s", (saved["receipt_id"],)).fetchone()
            if lot["request_id"] != draft.request_id:
                raise HTTPException(409, "此请求已用于关联其他收货。 / This request previously linked an existing receipt.")
            return {"id": saved["receipt_id"]}
        po = db.execute("SELECT * FROM purchase_lines WHERE id=%s", (draft.purchase_id,)).fetchone()
        if not po:
            raise HTTPException(404, "找不到采购行。 / Unknown purchase line.")
        receipt = db.execute("""INSERT INTO lots(request_id,sku,supplier_id,warehouse_id,received_qty,remaining_qty)
            VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING RETURNING receipt_id""",
            (draft.request_id, po["sku"], po["supplier_id"], po["warehouse_id"], draft.qty, draft.qty)).fetchone()
        if not receipt:
            raise HTTPException(409, "此请求已用于独立收货。 / Request already used for a separate receipt.")
        db.execute("INSERT INTO po_receipts(id,purchase_id,receipt_id,qty) VALUES (%s,%s,%s,%s)",
                   (draft.request_id, draft.purchase_id, receipt["receipt_id"], draft.qty))
        return {"id": receipt["receipt_id"]}


@router.post("/invoices", dependencies=[Depends(writable_target)])
def add_invoice(draft: Invoice):
    with domain.connect("inventory") as db:
        if not existing_request(db, "invoice_lines", draft):
            po = db.execute("SELECT supplier_id FROM purchase_lines WHERE id=%s", (draft.purchase_id,)).fetchone()
            if not po:
                raise HTTPException(404, "找不到采购行。 / Unknown purchase line.")
            result = db.execute("""INSERT INTO invoice_lines
                (id,purchase_id,supplier_id,invoice_number,line_number,qty,unit_price,currency)
                VALUES (%(request_id)s,%(purchase_id)s,%(supplier_id)s,%(invoice_number)s,%(line_number)s,
                        %(qty)s,%(unit_price)s,%(currency)s)
                ON CONFLICT(supplier_id,invoice_number,line_number) DO NOTHING RETURNING id""",
                {**draft.model_dump(), **po})
            if not result.fetchone():
                raise HTTPException(409, "该供应商发票行已登记。 / This supplier invoice line already exists.")
    return {"id": draft.request_id}


def set_price(source, table, key, identity, draft):
    ref_table, ref_field = ("lots", "receipt_id") if source == "inventory" else ("orders", "id")
    with domain.connect(source) as db:
        # Lock the parent even for a first price (when the cost row doesn't exist).
        if not db.execute(f"SELECT 1 FROM {ref_table} WHERE {ref_field}=%s FOR UPDATE", (identity,)).fetchone():
            raise HTTPException(404, "找不到原始单据。 / Unknown source record.")
        old = db.execute(f"SELECT * FROM {table} WHERE {key}=%s", (identity,)).fetchone()
        if old and (old["unit_price"], old["currency"]) == (draft.unit_price, draft.currency):
            return {"version": old["version"]}
        if draft.version != (old["version"] if old else 0):
            raise HTTPException(409, "价格已变更，请刷新。 / Price changed. Refresh to review.")
        version = draft.version + 1
        db.execute(f"""INSERT INTO {table}({key},unit_price,currency,version) VALUES (%s,%s,%s,%s)
                    ON CONFLICT({key}) DO UPDATE SET unit_price=excluded.unit_price,
                    currency=excluded.currency,version=excluded.version""",
                   (identity, draft.unit_price, draft.currency, version))
        return {"version": version}


@router.put("/lot-costs/{receipt_id}", dependencies=[Depends(writable_target)])
def save_lot_cost(receipt_id: Id, draft: Price):
    return set_price("inventory", "lot_costs", "receipt_id", receipt_id, draft)


@router.put("/sale-prices/{order_id}", dependencies=[Depends(writable_target)])
def save_sale_price(order_id: Id, draft: Price):
    return set_price("sales", "sale_prices", "order_id", order_id, draft)


def reconcile(purchases, receipt_links, invoices):
    received = defaultdict(int)
    billed = defaultdict(list)
    for link in receipt_links:
        received[link["purchase_id"]] += link["qty"]
    for invoice in invoices:
        billed[invoice["purchase_id"]].append(invoice)
    for po in purchases:
        lines = billed[po["id"]]
        actual = received[po["id"]]
        invoice_qty = sum(i["qty"] for i in lines)
        issues = []
        if actual != po["qty"]:
            issues.append("short_receipt" if actual < po["qty"] else "over_receipt")
        if not lines:
            issues.append("missing_invoice")
        elif invoice_qty != actual:
            issues.append("over_invoiced" if invoice_qty > actual else "under_invoiced")
        if po["unit_price"] is None:
            issues.append("missing_po_price")
        for invoice in lines:
            same_currency = invoice["currency"] == po["currency"]
            invoice["unit_variance"] = (invoice["unit_price"] - po["unit_price"]
                                        if po["unit_price"] is not None and same_currency else None)
            if po["currency"] and not same_currency and "currency_mismatch" not in issues:
                issues.append("currency_mismatch")
            if invoice["unit_variance"] and "price_variance" not in issues:
                issues.append("price_variance")
        po.update(received_qty=actual, open_qty=max(0, po["qty"] - actual), invoiced_qty=invoice_qty,
                  receipt_variance=actual-po["qty"], invoice_qty_variance=invoice_qty-actual, issues=issues)


def valuation(lots, orders, allocations, lot_costs, sale_prices):
    costs = {r["receipt_id"]: r for r in lot_costs}
    prices = {r["order_id"]: r for r in sale_prices}
    totals = defaultdict(lambda: [0, Decimal(0)])
    lot_values, margins = [], []
    for lot in lots:
        key = lot["receipt_id"]
        cost = costs.get(key)
        currency = cost["currency"] if cost else None
        qty = lot["remaining_qty"]
        amount = qty * cost["unit_price"] if cost else (None if qty else Decimal(0))
        lot_values.append({**lot, "currency": currency, "value": amount})
        if qty:
            group = totals[(lot["sku"], lot["warehouse_id"], currency)]
            group[0] += qty
            if cost:
                group[1] += amount
    by_order = defaultdict(list)
    for allocation in allocations:
        by_order[allocation["order_id"]].append(allocation)
    for order in orders:
        sold = by_order[order["id"]]  # Net of postings which returned units to their original lot.
        price = prices.get(order["id"])
        shipped = sum(a["qty"] for a in sold)
        missing = 0
        by_currency = defaultdict(Decimal)
        for a in sold:
            cost = costs.get(a["receipt_id"])
            if cost:
                by_currency[cost["currency"]] += cost["unit_price"] * a["qty"]
            else:
                missing += a["qty"]
        revenue = shipped * price["unit_price"] if price else None
        currency = price["currency"] if price else None
        complete = shipped > 0 and price and not missing and set(by_currency) == {currency}
        margin = revenue - by_currency[currency] if complete else None
        margins.append({**order, "shipped_qty": shipped, "missing_cost_qty": missing, "cogs": dict(by_currency),
                        "revenue": revenue, "currency": currency, "margin": margin,
                        "margin_rate": margin/revenue if margin is not None and revenue else None})
    summary = [{"sku": sku, "warehouse_id": wh, "currency": currency, "qty": qty,
                "value": amount if currency else None}
               for (sku, wh, currency), (qty, amount) in totals.items()]
    return lot_values, margins, summary


def read_records(settings):
    result = {k: [] for k in ("purchase_lines", "receipt_links", "invoices", "lot_costs", "sale_prices",
                              "lot_values", "order_margins", "inventory_totals")}
    result.update(available=not connections.is_remote(settings), write_target=writeback.target_signature(settings))
    if not result["available"]:
        return result
    with domain.business_snapshot(("sales", "inventory")) as (_, sales, inventory):
        # The repeatable-read inventory snapshot is shared by receiving, matching and valuation.
        for table, output in (("purchase_lines","purchase_lines"), ("po_receipts","receipt_links"),
                              ("invoice_lines","invoices")):
            result[output] = inventory.execute(f"SELECT * FROM {table} ORDER BY created_at DESC,id").fetchall()
        amendments = defaultdict(list)
        for amendment in inventory.execute("SELECT * FROM purchase_amendments ORDER BY purchase_id,version").fetchall():
            amendments[amendment["purchase_id"]].append(amendment)
        for po in result["purchase_lines"]:
            history = [{k: po[k] for k in ("created_at","expected_date","unit_price","currency")}]
            history.extend(amendments[po["id"]])
            po.update({k:history[-1][k] for k in ("expected_date","unit_price","currency")})
            po.update(version=len(history)-1, terms_history=history)
        result["lot_costs"] = inventory.execute("SELECT * FROM lot_costs ORDER BY receipt_id").fetchall()
        result["sale_prices"] = sales.execute("SELECT * FROM sale_prices ORDER BY order_id").fetchall()
        lots = inventory.execute("""SELECT receipt_id,lot_id,sku,warehouse_id,supplier_id,received_qty,remaining_qty
                                    FROM lots ORDER BY created_at DESC,receipt_id""").fetchall()
        orders = sales.execute("""SELECT id,sku,qty,warehouse_id,destination_id,created_at,status,initial_qty,revision
                                  FROM orders ORDER BY created_at DESC,id""").fetchall()
        allocations = domain.read_allocations(inventory)
    reconcile(result["purchase_lines"], result["receipt_links"], result["invoices"])
    result["lot_values"], result["order_margins"], result["inventory_totals"] = valuation(
        lots, orders, allocations, result["lot_costs"], result["sale_prices"])
    return result


@router.get("")
async def records():
    async with connections.change_lock:
        result = await run_in_threadpool(read_records, connections.load())
        return jsonable_encoder(result, custom_encoder={Decimal: lambda amount: format(amount,"f")})
