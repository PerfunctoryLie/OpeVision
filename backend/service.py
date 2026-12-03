"""Local HTTP API, read-only assistant, and inventory posting worker."""
import asyncio
import hmac
import json
import logging
import re
from collections import defaultdict
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import psycopg
import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import ai_connections, connections, data_export, domain, quote_import, supplier_analysis
from . import BUILD_VERSION
from .runtime import DB_NAMES, PORT, bundled_path, conninfo, instance_id, workspace_path_id

log = logging.getLogger("supplydesk")
PROMPT_FILE = bundled_path("backend", "prompts", "supply-desk.md")


class Question(BaseModel):
    expected_model: str | None = Field(default=None, min_length=1, max_length=64)
    expected_scopes: dict[str,str] | None = Field(default=None, max_length=4)
    expected_revision: str | None = Field(default=None,pattern=r"^[a-f0-9]{64}$")
    analysis_kind: str = Field(default="", pattern="^(|price|planning|supplier)$")
    analysis: str = Field(default="",max_length=5000)
    question: str = Field(min_length=1, max_length=800)
    sku: str = Field(max_length=120)
    lang: str = Field(default="zh", pattern="^(zh|en)$")


class AssistantWindow(BaseModel):
    token: str = Field(max_length=96)
    open: bool
    extra_css_px: float
    dpr: float


class QuoteEdit(BaseModel):
    sku: domain.DatabaseText = Field(max_length=120)
    supplier_id: domain.DatabaseText = Field(max_length=120)
    previous_currency: domain.DatabaseText = "HKD"
    unit_price: Decimal = Field(gt=0, max_digits=12, decimal_places=2)
    previous_price: Decimal = Field(gt=0, max_digits=30, decimal_places=18)


PERFORMANCE_METRICS = (
    ("on_time_rate", "准时率", "On-time rate", ("准时", "按时交付", "按期交付", "on-time", "on time", "punctual")),
    ("pass_rate", "合格率", "Pass rate", ("合格率", "良品率", "pass rate", "acceptance rate")),
    ("mean_lead_days", "平均交期", "Mean lead time", ("交期", "交货周期", "lead time", "lead-time")),
)


def performance_summary(question, state, metrics):
    english = question.lang == "en"
    if "supply" in state.get("removed_sources", []):
        return "Restore the supplier source to view performance." if english else "请恢复供应商库后查看绩效。"
    if question.sku in state.get("unmapped_skus", []):
        return "No matching supplier catalog entry." if english else "商品尚未匹配供应商目录，暂无可核对的绩效记录。"
    data = supplier_analysis.report(question.sku)
    if data["source_scope"] != state["source_scopes"]["supply"]["id"]:
        raise HTTPException(409, "供应商来源已变更，请刷新。 / Supplier source changed. Refresh and ask again.")
    labels = {"manual": ("本机实测", "Local observations"), "external": ("外部供应商记录", "External observations"),
              "example": ("本机示例", "Example observations")}
    zh_label, en_label = labels[data["source"]]
    label = en_label if english else zh_label
    period = "last 90 days" if english else "近 90 天"
    lines = [f"{question.sku} · {label} · {period} · {data['as_of']}"]
    text = question.question.casefold()
    def named(row):
        for name in (row["id"],row["name"]):
            if not name:continue
            word=re.escape(name.casefold())
            if re.search(r"(?<![a-z0-9_])"+word+r"(?![a-z0-9_])",text):
                return True
        return False
    named_suppliers=[row for row in data["suppliers"] if named(row)]
    candidates=named_suppliers or data["suppliers"]
    for field, zh, en, _ in metrics:
        title = en if english else zh
        days = field == "mean_lead_days"
        ascending = any(word in text for word in ("最低","最短","lowest","shortest"))
        descending = any(word in text for word in ("最高","最长","highest","longest"))
        reverse = descending or (not days and not ascending)
        values = sorted((row for row in candidates if row[field] is not None),
                        key=lambda row:row[field], reverse=reverse)
        lines.append(title)
        if not values:
            lines.append("No observations." if english else "当前期间没有此项观察记录。")
        for row in (values if named_suppliers else values[:20]):
            suffix = (" days" if english else " 天") if days else "%"
            value = row[field] if days else row[field] * 100
            lines.append(f"{row['name']} ({row['id']}) · {value:.2f}{suffix}")
        if not named_suppliers and len(values) > 20:
            lines.append(f"20 / {len(values)}")
    return "\n".join(lines)


def answer(question):
    state = connections.read_state()
    if question.analysis and (not question.expected_revision or question.expected_revision!=state.get("assistant_revision")):
        raise HTTPException(409,"页面数据已有更新，请刷新后重新提问。 / Workspace data changed. Refresh and ask again.")
    product = next((p for p in state["products"] if p["sku"] == question.sku), None)
    if question.sku in state.get("unmapped_skus", []):
        product = {"sku":question.sku, "name":"待映射商品 / Unmapped product", "unit":""}
    if not product:
        raise HTTPException(404, "Unknown SKU")
    def rows(name):
        return [row for row in state[name] if row["sku"] == question.sku]
    locations = {r["id"]: r["name"] for r in state["locations"]}
    balances, orders, allocations = (rows(k) for k in ("balances", "orders", "allocations"))
    linked = state.get("sales_inventory_linked", True)
    english = question.lang == "en"
    config = ai_connections.current()
    if question.expected_model is not None and question.expected_model != ai_connections.model_scope(config):
        raise HTTPException(409, "回答模型或凭据已变更，请刷新后重新提问。 / Response provider changed. Refresh and ask again.")
    mode = ai_connections.provider(config)
    text = question.question.casefold()
    metrics = [metric for metric in PERFORMANCE_METRICS if any(term in text for term in metric[3])] if not question.analysis else []
    evidence = {}
    if question.expected_scopes is not None:
        scopes = state["source_scopes"]
        price = question.analysis and question.analysis_kind == "price"
        supply_only = metrics or (question.analysis and question.analysis_kind in ("price","supplier"))
        keys = {"supply"} if supply_only and mode == "local" else {"sales","inventory","supply"}
        if price and any(row["sku"] == question.sku for row in state.get("material_costs", [])):
            keys.add("market")
        ids = {key:scopes[key]["id"] for key in keys if key in scopes}
        expected = {key:value for key,value in question.expected_scopes.items() if key in keys}
        if ids != expected:
            raise HTTPException(409, "数据源已变更，请刷新并重新查询。 / Sources changed. Refresh and ask again.")
        evidence["evidence"] = ids
    if any(phrase in text for phrase in ("适用报价","适用哪","哪份报价","哪版报价","which quote","applicable quote")):
        from . import quote_check
        return {"text":quote_check.chat_lookup(question,state),"mode":"local",**evidence}
    analysis = performance_summary(question, state, metrics) if metrics else question.analysis
    if mode != "local":
        try:
            instructions = PROMPT_FILE.read_text(encoding="utf-8-sig").strip()
        except (OSError, UnicodeError):
            instructions = ""
        if not instructions:
            raise HTTPException(503, "Cannot load the assistant prompt." if english else "无法读取内置提示词，请检查 Markdown 文件。")
        # Only curated business fields reach the selected provider; no connection settings or write tools.
        receipts = rows("receipts")
        def fields(row, names):
            return {name:row[name] for name in names.split() if name in row and not isinstance(row[name], (dict, list))}
        context = {"product": fields(product, "sku name unit"),
                   "stock": [fields(row, "sku warehouse_id qty") for row in balances],
                   "quotes": [fields(row, "sku supplier_id unit_price currency") for row in rows("quotes")],
                   "orders": [fields(row, "id sku warehouse_id destination_id qty status reason initial_qty revision created_at shipped_qty") for row in orders[:100]],
                   "receipts": [fields(row, "id lot_id sku supplier_id warehouse_id qty created_at") for row in receipts[:100]],
                   "allocations": [fields(row, "order_id lot_id receipt_id sku supplier_id warehouse_id destination_id qty") for row in allocations[:200]],
                   "record_counts_before_truncation": {"orders": len(orders), "receipts": len(receipts),
                                                       "allocations": len(allocations)}}
        place_ids = {row[field] for group in ("stock", "quotes", "orders", "receipts", "allocations")
                     for row in context[group] for field in ("warehouse_id", "supplier_id", "destination_id")
                     if field in row}
        context["places"] = {key: locations[key] for key in locations if key in place_ids}
        context["removed_sources"] = state.get("removed_sources", [])
        context["sales_inventory_linked"] = linked
        if not linked:
            for row in context["allocations"]:
                row.pop("order_id", None)
        language = "English" if english else "简体中文"
        messages = [{"role": "system", "content": instructions + "\n\n本次回答语言为 " + language + "。"},
                    {"role": "user", "content": json.dumps({"question": question.question,
                     "business_data": context, "workspace_analysis":analysis}, ensure_ascii=False, default=str)}]
        return {"text":ai_connections.chat(config, messages), "mode":mode, **evidence}
    if analysis:
        return {"mode":"local","text":analysis if metrics else f"{question.sku} · " + ("Workspace calculation" if english else "工作台计算结果") + "\n" + analysis, **evidence}
    stock = sum(row["qty"] for row in balances)
    shipped = sum(row["qty"] for row in allocations)
    waiting = sum(max(0, row["qty"] - row["shipped_qty"]) for row in orders if row["status"] == "pending")
    unit = product["unit"]
    if english and unit == "件":
        unit = "units"
    items = [f"{product['name']} · {question.sku}"]
    removed = set(state.get("removed_sources", []))
    if removed:
        names = {"inventory":"库存", "sales":"销售", "supply":"供应商"}
        items.append("Removed sources: " + ", ".join(sorted(removed)) if english else
                     "已从工作台移除：" + "、".join(names[k] for k in sorted(removed)) + "。")
    if not removed.intersection(("inventory","sales")):
        if linked:
            items.append(f"On hand {stock} {unit}, shipped {shipped} {unit}, awaiting dispatch {waiting} {unit}." if english else
                         f"现有库存 {stock} {unit}，已出库 {shipped} {unit}，待出库 {waiting} {unit}。")
        else:
            items.append(f"Inventory ledger: on hand {stock} {unit}, shipped {shipped} {unit}. Sales ledger: awaiting dispatch {waiting} {unit}." if english else
                         f"库存库现存 {stock} {unit}，记录出库 {shipped} {unit}。销售库记录待出库 {waiting} {unit}。")
    elif "inventory" not in removed:
        items.append(f"On hand {stock} {unit}." if english else f"现有库存 {stock} {unit}。")
    q = question.question.lower()
    quote_question = any(word in q for word in ("报价", "价格", "quote", "price"))
    route_question = any(word in q for word in ("发货", "发给", "去向", "流向", "追溯", "shipment", "shipped", "route"))
    recent = any(word in q for word in ("最近", "最新", "recent", "latest", "last"))
    if any(term in q for term in ("概况","概览","summary","summaris","summariz","overview")):
        if "sales" not in removed:
            hkt=timezone(timedelta(hours=8))
            today=datetime.now(hkt).date()
            monday=today-timedelta(days=today.weekday())
            weekly=sum(r["qty"] for r in orders
                       if monday<=datetime.fromisoformat(str(r["created_at"]).replace("Z","+00:00")).astimezone(hkt).date()<=today)
            items.append(f"Sales: {len(orders)} orders, {weekly} {unit} ordered this week." if english else
                         f"销售库 · 共 {len(orders)} 笔订单，本周订购 {weekly} {unit}。")
        if "supply" not in removed:
            for quote in rows("quotes"):
                sid=quote["supplier_id"]
                items.append(f"{locations.get(sid,sid)} · {quote['currency']} {quote['unit_price']:.2f} / {unit}")
        if "inventory" not in removed:
            for row in balances:
                wh=row["warehouse_id"]
                items.append(f"{locations.get(wh,wh)} · {row['qty']} {unit}")
    elif any(term in q for term in ("库存变动","库存流水","stock movement","stock change")):
        from . import stock_control
        events=stock_control.ledger(question.sku)
        if events["available"]:
            for row in events["rows"][:5]:
                items.append(f"{row['event_id']} · {row['lot_id']} · {row['delta']:+} → {row['balance']} {unit}")
        else:
            items.append("Event ledger unavailable for this source." if english else "当前库存源未提供逐笔流水。")
    elif quote_question or (not route_question and any(word in q for word in ("供应商", "supplier"))):
        quotes = rows("quotes")
        quoted = {row["supplier_id"] for row in quotes}
        for row in quotes:
            sid = row["supplier_id"]
            items.append(f"{locations.get(sid, sid)} · {row['currency']} {row['unit_price']:.2f} / {unit}")
        if not quotes:
            items.append("No registered quotes." if english else "当前商品暂无报价。")
        if not quote_question:
            for sid in sorted({r["supplier_id"] for r in rows("receipts")} - quoted):
                items.append(f"{locations.get(sid, sid)} · " +
                             ("previously received, no current quote" if english else "有收货记录，暂无报价"))
    elif not route_question and any(word in q for word in ("库存", "还剩", "stock", "inventory", "仓库", "余额", "balance")):
        for row in balances:
            warehouse = row["warehouse_id"]
            items.append(f"{locations.get(warehouse, warehouse)} · {row['qty']} {unit}")
    elif route_question and recent:
        # read_state returns orders newest first by registration date.
        latest = [order for order in orders if order["shipped_qty"] > 0][:5]
        if latest:
            items.append("Latest shipped orders by order date:" if english else "按销售单登记时间，最近已出库的订单：")
        else:
            items.append("No shipped orders." if english else "当前商品暂无已出库订单。")
        for order in latest:
            wh, dest = order["warehouse_id"], order["destination_id"]
            items.append(f"{order['id']} · {locations.get(wh, wh)} → {locations.get(dest, dest)} · {order['shipped_qty']} {unit}")
    else:
        volumes = defaultdict(int)
        for row in allocations:
            route = (row["supplier_id"], row["warehouse_id"], row["destination_id"])
            volumes[route] += row["qty"]
        items.append("Posted shipment routes" if english else "已出库货物的来源与去向")
        for route, qty in volumes.items():
            items.append(" → ".join(locations.get(x, x) for x in route) + f" · {qty} {unit}")
    return {"text": "\n".join(items), "mode": "local", **evidence}


def run_service(config):
    from . import receiving_review, quote_check, delivery_impact, ai_log
    from . import decision_records, decision_settings
    from . import writeback
    from . import price_analysis, stock_control, market_connection, quote_versions
    from .window_host import WindowHost, launch_client
    window_host = WindowHost(config["control"])
    domain.initialize(lambda kind: conninfo("app", DB_NAMES[kind], config))
    supplier_analysis.initialize()
    decision_records.initialize()
    receiving_review.initialize()

    async def worker():
        while True:
            try:
                await asyncio.to_thread(domain.process_pending)
            except Exception as exc:
                log.warning("Retrying inventory worker after %s", type(exc).__name__)
            await asyncio.sleep(2)

    @asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(worker())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="OpeVision", version=BUILD_VERSION, lifespan=lifespan)
    hosts = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
    origins = {"http://" + value for value in hosts}

    @app.middleware("http")
    async def local_access(request: Request, call_next):
        if request.headers.get("host", "") not in hosts:
            return JSONResponse({"detail": "Local host required"}, status_code=403)
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            origin = request.headers.get("origin")
            if origin is not None and origin not in origins:
                return JSONResponse({"detail": "Same-origin requests only"}, status_code=403)
            if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
                return JSONResponse({"detail": "Use application/json"}, status_code=415)
        try:
            response = await writeback.intercept(request)
        except HTTPException as exc:
            response = JSONResponse({"detail":exc.detail},status_code=exc.status_code)
        if response is None:
            response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        return response

    @app.exception_handler(psycopg.OperationalError)
    async def disconnected(request, exc):
        return JSONResponse({"detail": "数据库连接暂不可用 / Database unavailable"}, status_code=503)

    @app.get("/api/health")
    def health():
        return {"ok": True, "application": "supply-desk", "version":BUILD_VERSION, "instance": instance_id(), "workspace": workspace_path_id(),
                "model": ai_connections.health_mode()}

    @app.post("/api/assistant")
    def assistant(q: Question):
        return answer(q)

    @app.post("/api/desktop/assistant", include_in_schema=False)
    def resize_assistant(change: AssistantWindow):
        if not (0 <= change.extra_css_px <= 2000 and 0.1 <= change.dpr <= 16):
            raise HTTPException(422, "Invalid desktop dimensions")
        try:
            result = window_host.resize(change.token, change.open, change.extra_css_px, change.dpr)
        except OSError:
            return {"status": "unavailable", "added_css_px": 0}
        if result["status"] == "forbidden":
            raise HTTPException(403, "Invalid desktop session")
        return result

    @app.post("/api/desktop/launch", include_in_schema=False)
    def launch_desktop(request: Request):
        if (not request.client or request.client.host != "127.0.0.1" or
                request.headers.get("origin") != "http://" + request.headers["host"] or
                request.headers.get("x-requested-with") != "SupplyDesk"):
            raise HTTPException(403, "Launch from this local workspace")
        try:
            launched = launch_client(config["control"])
        except OSError as exc:
            raise HTTPException(503, "Cannot open the desktop client") from exc
        if not launched:
            raise HTTPException(503, "Microsoft Edge is unavailable")
        return {"status": "launched"}

    @app.put("/api/quotes", dependencies=[Depends(connections.require_local)])
    def update_quote(change: QuoteEdit):
        with domain.connect("supply") as db:
            quote_versions.edit_catalogue(db,change)
        return {"sku": change.sku, "supplier_id": change.supplier_id, "unit_price": change.unit_price}

    @app.post("/api/_stop", include_in_schema=False)
    def stop(request: Request):
        token = request.headers.get("x-local-control", "")
        if not token.isascii() or not hmac.compare_digest(token, config["control"]):
            raise HTTPException(403)
        server.should_exit = True
        return {"stopping": True}

    app.include_router(ai_connections.router)
    app.include_router(decision_records.router)
    app.include_router(decision_settings.router)
    app.include_router(receiving_review.router)
    app.include_router(quote_check.router)
    app.include_router(delivery_impact.router)
    app.include_router(writeback.router)
    local_only = [Depends(connections.require_local)]
    app.include_router(supplier_analysis.router)
    app.include_router(price_analysis.router, dependencies=local_only)
    app.include_router(stock_control.router)
    app.include_router(market_connection.router)
    app.include_router(connections.router)
    app.include_router(domain.router, dependencies=local_only)
    app.include_router(ai_log.router, dependencies=local_only)
    app.include_router(data_export.router, dependencies=local_only)
    app.include_router(quote_import.router, dependencies=[Depends(quote_versions.local_read)])
    app.include_router(quote_versions.router)
    app.mount("/", StaticFiles(directory=bundled_path("web"), html=True), name="client")
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, log_level="info",
                                           proxy_headers=False, access_log=False))
    server.run()

