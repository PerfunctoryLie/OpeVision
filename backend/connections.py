"""Bind each business snapshot to the local ledger or a read-only JSON endpoint."""
import asyncio
import hashlib
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.client import HTTPException as TransportError
from ipaddress import ip_address
from typing import Annotated, Literal
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request as WebRequest
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from . import credentials, domain, source_mapping
from .runtime import DATA, PORT

class ConnectionRoute(APIRoute):
    """Keep Pydantic's raw validation input out of credential-edit responses."""

    def get_route_handler(self):
        original = super().get_route_handler()

        async def handle(request):
            try:
                return await original(request)
            except RequestValidationError:
                raise HTTPException(422, "数据源、请求格式或连接字段无效。 / Invalid data source or connection fields.") from None
        return handle


router = APIRouter(prefix="/api")
binding_routes = APIRouter(prefix="/connections", route_class=ConnectionRoute)
Source = Literal["supply", "sales", "inventory"]
SETTINGS = DATA / "business-connections.json"
LIMIT = 4 * 1024 * 1024
change_lock = asyncio.Lock()
settings_io = threading.RLock()


class EditVersion(BaseModel):
    expected_version: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class Binding(EditVersion):
    mode: Literal["local", "api"]
    label: str = Field(default="", max_length=120)
    url: str = Field(default="", max_length=2048)
    token: str | None = Field(default=None, max_length=8192)
    mapping: dict[str,source_mapping.TableMap] = Field(default_factory=dict,max_length=20)
    save_as_new: bool = False
    access: Literal["read","write"] = "read"


Id = Annotated[str, Field(min_length=1, max_length=120)]
Quantity = Annotated[int, Field(ge=0, strict=True, le=9007199254740991)]
Price = Annotated[float, Field(gt=0, strict=True, allow_inf_nan=False)]


class Product(BaseModel):
    sku: Id
    name: Id
    unit: Id


class Place(BaseModel):
    id: Id
    name: Id
    kind: Literal["supplier", "warehouse", "customer", "distribution"]
    lon: float | None = Field(default=None, ge=-180, le=180, strict=True)
    lat: float | None = Field(default=None, ge=-90, le=90, strict=True)


class Quote(BaseModel):
    sku: Id
    supplier_id: Id
    unit_price: Price
    currency: Id


class Balance(BaseModel):
    sku: Id
    warehouse_id: Id
    qty: Quantity


class Receipt(Balance):
    id: Id
    lot_id: Id
    supplier_id: Id
    created_at: datetime


class Lot(BaseModel):
    lot_id: Id
    receipt_id: Id
    sku: Id
    supplier_id: Id
    warehouse_id: Id
    received_qty: Quantity
    remaining_qty: Quantity
    created_at: datetime


class Allocation(Balance):
    order_id: Id
    lot_id: Id
    receipt_id: Id
    supplier_id: Id
    destination_id: Id


class Sale(Balance):
    id: Id
    destination_id: Id
    shipped_qty: Quantity
    initial_qty: Quantity
    revision: Quantity
    status: Literal["shipped", "pending"]
    reason: str | None = Field(default=None, max_length=120)
    created_at: datetime
    picks: list[domain.Pick] = Field(default_factory=list, max_length=200)


class Revision(BaseModel):
    order_id: Id
    revision: Quantity
    qty: Quantity
    note: str = Field(max_length=500)
    posted: bool = Field(strict=True)
    created_at: datetime


TABLES = {
    "supply": {"products": Product, "locations": Place, "quotes": Quote},
    "sales": {"orders": Sale, "revisions": Revision},
    "inventory": {"receipts": Receipt, "lots": Lot, "balances": Balance, "allocations": Allocation},
}
ROW_KEYS = {
    "products": ("sku",), "locations": ("id",), "quotes": ("sku", "supplier_id"),
    "orders": ("id",), "revisions": ("order_id", "revision"), "receipts": ("id",),
    "lots": ("lot_id",), "balances": ("sku", "warehouse_id"),
    "allocations": ("order_id", "lot_id"),
}


def load():
    try:
        # Windows cannot replace a file while another thread has it open
        # without FILE_SHARE_DELETE. Serialize the brief read and rename.
        with settings_io:
            return json.loads(SETTINGS.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def is_remote(settings):
    return any(row.get("mode") == "api" or row.get("removed") for row in settings.values())


def scope_id(source, row):
    if row.get("mode") != "api":
        return source + "-local"
    # A new credential, field mapping or connection can grant a different view at the same URL.
    identity = [source, row["url"], row.get("active_profile"), row.get("mapping",{}), row.get("secret","")]
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:32]


def binding_version(row):
    active = {key:value for key,value in row.items() if key != "profiles"}
    return hashlib.sha256(json.dumps(active, sort_keys=True).encode()).hexdigest()


def check_form_version(binding, row):
    if binding.expected_version is not None and binding.expected_version != binding_version(row):
        raise HTTPException(409, "当前连接已在其他窗口变更，请重开表单核对。 / Connection changed. Reopen the form to review.")


def describe(settings):
    from . import writeback
    sources = {}
    for key in TABLES:
        row = settings.get(key, {})
        sources[key] = {"mode": row.get("mode", "local"), "label": row.get("label", ""),
                        "url": row.get("url", ""), "has_token": bool(row.get("secret")),
                        "removed": bool(row.get("removed")), "mapping":row.get("mapping",{}),
                        "access":row.get("access","read"), "edit_version":binding_version(row)}
    return {"sources": sources, "read_only": is_remote(settings),"write_actions":writeback.actions(settings),
            "write_target":writeback.target_signature(settings)}


def candidate(binding, previous):
    row = {"mode": binding.mode, "label": binding.label.strip()}
    if binding.mode == "local":
        return row
    url = binding.url.strip()
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port
        if not host or parts.scheme not in {"http", "https"} or parts.username is not None or parts.password is not None:
            raise ValueError
        if not url.isascii() or any(ch in url for ch in ("#", "?", "\\")) or any(
                ord(ch) <= 32 or ord(ch) == 127 for ch in url):
            raise ValueError
    except ValueError:
        raise HTTPException(422, "请填写完整 HTTP(S) 数据地址，凭据请填在令牌栏。 / Invalid snapshot URL.")
    loopback = host.lower().rstrip(".") == "localhost"
    try:
        loopback |= ip_address(host).is_loopback
    except ValueError:
        pass
    if parts.scheme == "http" and not loopback:
        raise HTTPException(422, "远程数据源需要 HTTPS。 / Remote data sources require HTTPS.")
    if loopback and (port or (443 if parts.scheme == "https" else 80)) == PORT:
        raise HTTPException(422, "请选择另一服务的数据地址。 / Cannot bind this workspace to itself.")
    row["url"] = url
    if binding.access == "write":
        row["access"] = "write"
        if binding.mapping:
            raise HTTPException(422,"有字段映射的快照仅支持只读 / Mapped snapshots support read-only access")
        if previous.get("url")==url and previous.get("peer") and not binding.save_as_new and not binding.token:
            row["peer"]=previous["peer"]
    if binding.mapping:
        row["mapping"] = {k:v.model_dump(exclude_none=True,exclude_defaults=True) for k,v in binding.mapping.items()}
    if binding.token is None:
        if not binding.save_as_new and previous.get("url") == url and previous.get("secret"):
            row["secret"] = previous["secret"]
    elif binding.token:
        if not all(33 <= ord(ch) <= 126 for ch in binding.token):
            raise HTTPException(422, "无效的 Bearer 令牌。 / Invalid Bearer token.")
        row["secret"] = credentials.encrypt_text(binding.token)
    return row


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def endpoint(row):
    try:
        return row["url"], credentials.decrypt_text(row["secret"]) if row.get("secret") else ""
    except (ValueError, OSError):
        raise HTTPException(503, "请重新填写该数据源的令牌。 / Cannot open this data source credential.") from None


def fetch(address):
    url, token = address
    headers = {"Accept": "application/json", "X-SupplyDesk-Snapshot": "1"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        request = Request(url, headers=headers)
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=5) as response:
            if response.status != 200:
                raise HTTPException(502, f"数据接口返回 HTTP {response.status}。 / Source unavailable.")
            raw = response.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise HTTPException(502, "数据快照超过 4 MiB。 / Snapshot exceeds 4 MiB.")
        return json.loads(raw)
    except HTTPError as exc:
        exc.close()
        raise HTTPException(502, f"数据接口返回 HTTP {exc.code}。 / Source unavailable.") from None
    except (URLError, TransportError, OSError, ValueError, RecursionError) as exc:
        raise HTTPException(502, "无法读取有效的 JSON 快照。 / Could not read the JSON snapshot.") from exc


def validated(source, payload):
    rows = {}
    for table, model in TABLES[source].items():
        if not isinstance(payload, dict) or not isinstance(payload.get(table), list):
            raise HTTPException(502, f"数据快照需要数组 {table}。 / Expected array: {table}.")
        clean = []
        seen = set()
        for index, record in enumerate(payload[table], 1):
            try:
                item = model.model_validate(record).model_dump()
                stamp = item.get("created_at")
                if stamp is not None:
                    if stamp.tzinfo is None:
                        raise ValueError("Time zone required")
                    item["created_at"] = stamp.astimezone(timezone.utc).isoformat()
            except ValidationError as exc:
                location = exc.errors(include_input=False, include_url=False)[0]["loc"]
                field = ".".join(map(str, location)) or table
                raise HTTPException(502, f"{table} 第 {index} 行字段 {field} 无效。 / Invalid {field} in row {index}.") from None
            except (ValueError, OverflowError):
                raise HTTPException(502, f"{table} 第 {index} 行需要带时区的时间。 / Expected timestamp with timezone.")
            key = tuple(item[field] for field in ROW_KEYS[table])
            if key in seen:
                raise HTTPException(502, f"{table} 第 {index} 行编号重复。 / Duplicate key in row {index}.")
            seen.add(key)
            clean.append(item)
        if "created_at" in model.model_fields:
            clean.sort(key=lambda r: r["created_at"], reverse=True)
        rows[table] = clean
    return rows


def allocations_match_orders(state):
    orders = {row["id"]:row for row in state["orders"]}
    shipped = {}
    for allocation in state["allocations"]:
        key = allocation["order_id"]
        order = orders.get(key)
        if not order or any(allocation[field] != order[field] for field in ("sku","warehouse_id","destination_id")):
            return False
        shipped[key] = shipped.get(key, 0) + allocation["qty"]
    return all(shipped.get(key, 0) == row["shipped_qty"] for key, row in orders.items())


def read_state(*, peer_snapshot=False):
    from . import writeback
    from . import market_connection, price_analysis
    settings = load()
    market = market_connection.current()
    # Check the same captured bindings used for the read. A concurrent switch
    # must not turn a local-only peer export into an external forwarding hop.
    if peer_snapshot and (is_remote(settings) or market["mode"] == "api"):
        raise HTTPException(409, "外部数据源不能继续转接。 / Nested snapshot connections are unsupported.")
    removed = [source for source, row in settings.items() if row.get("removed")]
    external = {source: endpoint(row) for source, row in settings.items() if row.get("mode") == "api" and source not in removed}
    local_sources = set(TABLES).difference(external, removed)
    state = domain.read_state(local_sources) if local_sources else {}
    if peer_snapshot:
        state.pop("quote_version_terms",None)
    observation_revision=[]
    if "supply" in local_sources and not peer_snapshot:
        with domain.connect("supply") as supply:
            observation_revision=supply.execute("""SELECT sku,supplier_id,revision FROM supplier_observation_sets
                ORDER BY sku,supplier_id""").fetchall()
    if external:
        # If the three bindings use the same service and credential, take one snapshot.
        addresses = list(dict.fromkeys(external.values()))
        with ThreadPoolExecutor(max_workers=len(addresses)) as pool:
            snapshots = dict(zip(addresses, pool.map(fetch, addresses)))
        for source, address in external.items():
            payload = source_mapping.translate(snapshots[address],settings[source].get("mapping"))
            state.update(validated(source, payload))
            if source == "supply":
                state.update(price_analysis.optional_inputs(payload))
                state["external_quote_source"]=True
                observation_revision=payload.get("supplier_observations",[])
            if source == "sales":
                # A compatible peer reports its posting control with its sales.
                # Generic feeds may omit it; never borrow the local setting.
                paused = payload.get("posting_paused")
                state["posting_paused"] = paused if type(paused) is bool else None
    for source in removed:
        state.update({key:[] for key in TABLES[source]})
    if "sales" in removed:
        state["posting_paused"] = None
    record_skus = {row["sku"] for key in ("orders","balances","receipts","lots","allocations","quotes")
                   for row in state.get(key, [])}
    state["unmapped_skus"] = sorted(record_skus - {row["sku"] for row in state.get("products", [])})
    if "supply" in removed:
        state.update(quote_tiers=[],material_costs=[])
        state["products"] = [{"sku":sku,"name":sku,"unit":""} for sku in state["unmapped_skus"]]
    state.update(market_connection.read_market(state.get("material_costs",[]), market))
    scopes = {source: {"id":scope_id(source, settings.get(source,{})),
                       "label":settings.get(source,{}).get("label","")}
              for source in TABLES if source not in removed}
    if state["market_mode"] != "removed" and (state["market_mode"] == "api" or "supply" not in removed):
        scopes["market"] = {"id":state["market_scope_id"], "label":state["market_label"]}
    state["source_scopes"] = scopes
    # Local auto-incremented order numbers are unique only inside one ledger.
    # A mapped response can hold unrelated tenants' tables under a single URL.
    # Only the canonical sales and inventory sections of a common snapshot
    # establish a shared order namespace.
    state["sales_inventory_linked"] = (
        "sales" not in removed and "inventory" not in removed
        and external.get("sales") == external.get("inventory")
        and not any(settings.get(source, {}).get("mapping") for source in ("sales","inventory"))
    )
    if state["sales_inventory_linked"] and "sales" in external:
        payload = snapshots[external["sales"]]
        state["sales_inventory_linked"] = (payload.get("sales_inventory_linked", True) is True
                                           and allocations_match_orders(state))
    if not peer_snapshot:
        from .quote_versions import fingerprint, today
        state["assistant_revision"]=fingerprint([today(),state,observation_revision,sorted(removed)])
    return {**state, "connection_read_only": bool(external or removed), "removed_sources":removed,
            "write_actions":writeback.actions(settings),"write_target":writeback.target_signature(settings)}


@router.get("/state")
def state(request: WebRequest):
    with_observations = bool(request.headers.get("X-SupplyDesk-Snapshot"))
    snapshot = read_state(peer_snapshot=with_observations or getattr(request.state, "peer_snapshot", False))
    if with_observations:
        with domain.connect("supply") as db:
            snapshot["supplier_observations"] = db.execute(
                "SELECT sku,supplier_id,currency,observations AS rows FROM supplier_observation_sets ORDER BY sku,supplier_id"
            ).fetchall()
    return snapshot


@router.get("/health/detail")
def health_detail():
    from . import ai_connections, domain
    from . import BUILD_VERSION
    from .runtime import PORT, PGPORT, URL, workspace_path_id
    from fastapi import HTTPException

    settings = load()
    source_order = ["supply", "sales", "inventory"]
    table_map = {
        "supply": ["products", "locations", "quotes"],
        "sales": ["orders"],
        "inventory": ["lots"],
    }

    ok = True
    databases = []

    for name in source_order:
        row = settings.get(name) or {}
        removed = bool(row.get("removed", False))
        mode = row.get("mode")

        if removed:
            databases.append({
                "name": name,
                "mode": "removed",
                "status": "removed",
                "rows": None,
                "error": None,
            })
            continue

        if mode == "api":
            databases.append({
                "name": name,
                "mode": "external",
                "status": "external",
                "rows": None,
                "error": None,
                "url": row.get("url"),
            })
            continue

        entry = {
            "name": name,
            "mode": "local",
            "status": "ok",
            "rows": {},
            "error": None,
        }

        try:
            with domain.connect(name) as conn:
                with conn.transaction():
                    conn.execute("SET LOCAL statement_timeout = '3s'")
                    for table in table_map[name]:
                        cursor = conn.execute(f"SELECT count(*) AS count FROM {table}")
                        result = cursor.fetchone()
                        entry["rows"][table] = result["count"] if result is not None else 0
        except Exception as exc:
            entry["status"] = "error"
            entry["rows"] = None
            entry["error"] = str(exc)[:200]
            ok = False

        databases.append(entry)

    demo_data = False
    supply_entry = databases[0]
    if supply_entry["mode"] == "local" and supply_entry["status"] == "ok":
        try:
            with domain.connect("supply") as conn:
                with conn.transaction():
                    conn.execute("SET LOCAL statement_timeout = '3s'")
                    cursor = conn.execute(
                        "SELECT count(*) AS count FROM locations WHERE id = ANY(%s)",
                        [list(domain.SEED_SUPPLIER_IDS)],
                    )
                    result = cursor.fetchone()
                    demo_data = bool(result and result["count"] > 0)
        except Exception:
            demo_data = False

    ai = {
        "mode": "unavailable",
        "model": None,
        "label": None,
        "has_key": False,
        "recovery_required": False,
    }

    try:
        config = ai_connections.current()
        public = ai_connections.public(config) or {}
        ai = {
            "mode": public.get("mode", "unavailable"),
            "model": public.get("model"),
            "label": public.get("label"),
            "has_key": public.get("has_key", False),
            "recovery_required": public.get("recovery_required", False),
        }
    except HTTPException:
        pass
    except Exception:
        pass

    return {
        "ok": ok,
        "version": BUILD_VERSION,
        "port": PORT,
        "pg_port": PGPORT,
        "url": URL,
        "workspace": workspace_path_id(),
        "databases": databases,
        "demo_data": demo_data,
        "ai": ai,
    }


@router.post("/demo/reset")
def reset_demo():
    """One-click reset of the demo/seed data to its initial state. Local only."""
    counts = domain.reset_demo_data()
    return {"ok": True, "counts": counts}


@binding_routes.get("")
def get_connections():
    return describe(load())


def check(source, row):
    source_mapping.check_mapping(source,row.get("mapping"))
    if row["mode"] == "local":
        data = domain.read_state({source})
    else:
        if row.get("access")=="write":
            from . import writeback
            instance,grants=writeback.probe(row)
            if row.get("peer") and row["peer"]!=instance:
                raise HTTPException(409,"保存的目标实例已更换，请重新配置 / Saved target instance changed")
            row.update(peer=instance,grants=grants)
        payload = source_mapping.translate(fetch(endpoint(row)),row.get("mapping"))
        data = validated(source,payload)
        if source == "supply":
            from . import price_analysis, supplier_analysis
            price_analysis.optional_inputs(payload)
            supplier_analysis.parse_external_sets(payload,data)
    return {"ok": True, "counts": {table: len(data[table]) for table in TABLES[source]}}


@binding_routes.post("/{source}/test")
def test_connection(source: Source, binding: Binding):
    old = load().get(source, {})
    check_form_version(binding, old)
    return check(source, candidate(binding, old))


def saved_profiles(row):
    profiles = row.get("profiles",{}).copy()
    active = row.get("active_profile")
    if row.get("mode") == "api" and not active:
        active = "existing"
        profiles[active] = {k:row[k] for k in ("mode","label","url","secret","mapping","access","peer","grants") if k in row}
    return profiles, active


@binding_routes.get("/profiles")
def profiles():
    settings = load()
    result = {}
    for source in TABLES:
        row = settings.get(source,{})
        saved, active = saved_profiles(row)
        result[source] = {"active":active,"removed":bool(row.get("removed")),
                          "items":[dict(id=key, label=value.get("label",""),url=value["url"],
                                        has_token=bool(value.get("secret")),mapping=value.get("mapping",{}),
                                        access=value.get("access","read"))
                                   for key,value in saved.items()]}
    return result


@binding_routes.get("/{source}/schema")
def mapping_schema(source: Source):
    return source_mapping.schema(source)


@binding_routes.put("/{source}")
async def save_connection(source: Source, binding: Binding):
    old = load().get(source, {})
    check_form_version(binding, old)
    if old.get("removed"):
        raise HTTPException(409,"请先在数据库管理中恢复 / Restore this database in Databases first")
    row = candidate(binding, old)
    if row["mode"] == "api":
        await run_in_threadpool(check, source, row)
    # Commit only a tested candidate. Other source updates can complete while testing.
    async with change_lock:
        settings = load()
        if settings.get(source, {}) != old:
            raise HTTPException(409, "连接已变更，请重新载入。 / Connection changed, reload settings.")
        saved, active = saved_profiles(old)
        if row["mode"] == "api":
            if not active or binding.save_as_new:
                if len(saved) >= 100:
                    raise HTTPException(422,"最多保存 100 项同类连接 / Profile limit reached")
                active = uuid4().hex
            saved[active] = row
        else:
            active = None
        settings[source] = {**row,"profiles":saved,"active_profile":active}
        write_settings(settings)
        return describe(settings)


@binding_routes.post("/{source}/profiles/{profile_id}/activate")
async def activate_profile(source: Source, profile_id: str):
    old = load().get(source,{})
    if old.get("removed"):
        raise HTTPException(409,"请先在数据库管理中恢复 / Restore the supplier, sales or inventory database first")
    saved, _ = saved_profiles(old)
    if profile_id not in saved:
        raise HTTPException(404,"Unknown profile")
    # The write-back capability probe refreshes the row's grants. Keep its
    # candidate separate from the old configuration used to detect conflicts.
    profile = saved[profile_id].copy()
    await run_in_threadpool(check,source,profile)
    async with change_lock:
        settings = load()
        if settings.get(source,{}) != old:
            raise HTTPException(409,"连接已变更，请刷新 / Connection changed; refresh")
        saved[profile_id] = profile
        settings[source] = {**profile,"active_profile":profile_id,"profiles":saved}
        write_settings(settings)
        return describe(settings)


@binding_routes.delete("/{source}/profiles/{profile_id}")
async def delete_profile(source: Source, profile_id: str):
    async with change_lock:
        settings = load()
        old = settings.get(source,{})
        saved,active = saved_profiles(old)
        if profile_id not in saved:
            raise HTTPException(404,"Unknown profile")
        del saved[profile_id]
        if active == profile_id:
            settings[source] = dict(mode="local",label="",removed=bool(old.get("removed")),profiles=saved)
        else:
            settings[source] = {**old,"active_profile":active,"profiles":saved}
        write_settings(settings)
        return describe(settings)


def write_settings(settings):
    with settings_io:
        tmp = SETTINGS.with_suffix(".tmp")
        tmp.write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")
        tmp.replace(SETTINGS)


class Visibility(BaseModel):
    removed: bool
    confirmation: str = ""


@router.put("/databases/{source}")
async def set_visibility(source: Source, change: Visibility):
    from .runtime import DB_NAMES
    if change.removed and change.confirmation != DB_NAMES[source]:
        raise HTTPException(422, "请输入完整库名 / Enter the exact database name")
    async with change_lock:
        settings = load()
        settings[source] = {**settings.get(source, {"mode":"local"}), "removed":change.removed}
        write_settings(settings)
        return describe(settings)


async def require_local():
    # Hold the binding stable until the local transaction/export is complete.
    async with change_lock:
        if is_remote(load()):
            raise HTTPException(409, "外部连接处于只读模式。 / Business writes and exports require local sources.")
        yield


router.include_router(binding_routes)
