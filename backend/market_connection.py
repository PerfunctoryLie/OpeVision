"""Independent, read-only material market source for supplier comparisons."""
import asyncio
import json

from fastapi import APIRouter, HTTPException
from starlette.concurrency import run_in_threadpool

from . import connections, source_mapping
from .price_analysis import MarketPrice, checked_rows
from .runtime import DATA

router = APIRouter(prefix="/api/market/connection", route_class=connections.ConnectionRoute)
FILE = DATA / "market-connection.json"
lock = asyncio.Lock()


def current():
    try:
        with connections.settings_io:
            return json.loads(FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"mode":"local"}


def public(row):
    return {"mode":row["mode"], "label":row.get("label",""), "url":row.get("url",""),
            "has_token":bool(row.get("secret")), "mapping":row.get("mapping",{}),
            "edit_version":connections.binding_version(row)}


def fetch(row):
    mapping = row.get("mapping",{})
    keys = mapping.get("material_prices",{})
    if set(mapping)-{"material_prices"} or set(keys.get("columns",{}))-set(MarketPrice.model_fields) or keys.get("row_columns"):
        raise HTTPException(422, "行情目标字段无效 / Invalid target market column.")
    raw = connections.fetch(connections.endpoint(row))
    payload = source_mapping.translate(raw,mapping)
    return checked_rows(payload, "material_prices", MarketPrice, ("material","currency","as_of"), required=True)


def read_market(cards, row=None):
    if row is None:
        row = current()
    mode = row["mode"]
    result = {"market_mode":mode, "market_error":"", "material_prices":[],
              "market_scope_id":connections.scope_id("market",row) if mode!="removed" else "",
              "market_label":row.get("label","")}
    if mode == "api":
        try:
            result["material_prices"] = fetch(row)
        except HTTPException as error:
            result["market_error"] = str(error.detail)
    elif mode == "local":
        # Each SKU retains its own recorded price; no substitution between cost cards.
        result["material_prices"] = [{k:card[k] for k in ("sku","material","currency","price_per_kg","as_of","source")}
                                     for card in cards]
    return result


def persist(row):
    with connections.settings_io:
        FILE.parent.mkdir(parents=True, exist_ok=True)
        temp = FILE.with_suffix(".tmp")
        temp.write_text(json.dumps(row, ensure_ascii=False), encoding="utf-8")
        temp.replace(FILE)
    return public(row)


@router.get("")
def settings():
    return public(current())


@router.post("/test")
def test_market(binding: connections.Binding):
    if binding.mode != "api":
        raise HTTPException(422, "请输入行情 API 地址 / Enter a market API URL.")
    old = current()
    connections.check_form_version(binding, old)
    prices = fetch(connections.candidate(binding, old))
    return {"ok":True, "counts":{"material_prices":len(prices)}}


@router.put("")
async def save(binding: connections.Binding):
    old = current()
    connections.check_form_version(binding, old)
    row = connections.candidate(binding, old)
    if row["mode"] == "api":
        await run_in_threadpool(fetch, row)
    async with lock:
        if old != current():
            raise HTTPException(409, "行情设置已变更，请重新打开 / Market settings changed.")
        return persist(row)


@router.delete("")
async def remove(change: connections.EditVersion | None = None):
    async with lock:
        if change is not None:
            connections.check_form_version(change, current())
        return persist({"mode":"removed"})
