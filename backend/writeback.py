"""Forward explicitly authorized business commands to one directly bound OpeVision peer."""
import hashlib
import hmac
import ipaddress
import json
import os
import re
from decimal import Decimal, InvalidOperation
from http.client import HTTPException as TransportError
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from fastapi import APIRouter, HTTPException, Request as WebRequest
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from . import connections
from .runtime import instance_id

router = APIRouter()
SOURCES = ("supply","sales","inventory")
REQUIRED = {"quote":("supply",),"count":("inventory",),"order":SOURCES,"receipt":SOURCES,
            "correction":SOURCES,"location":SOURCES}
OWNER = {"order":"sales","correction":"sales","receipt":"inventory","count":"inventory",
         "quote":"supply","location":"supply"}
PATHS = {("PUT","/api/quotes"):"quote",("POST","/api/stock/counts"):"count",("POST","/api/orders"):"order",
         ("POST","/api/receipts"):"receipt",("POST","/api/locations"):"location"}
LIMIT = 1_048_576


def target_signature(settings):
    # Archived profiles do not affect the destination of an open business form.
    active = [{k:row.get(k) for k in ("mode","url","secret","active_profile","removed","mapping","access","peer","grants")}
              for row in (settings.get(source,{}) for source in SOURCES)]
    return hashlib.sha256(json.dumps([instance_id(),active],sort_keys=True).encode()).hexdigest()[:32]


def root_url(row):
    url = row.get("url","").rstrip("/")
    if not urlsplit(url).path.endswith("/api/state"):
        raise HTTPException(422,"写回需要兼容的 /api/state 地址 / Write-back requires a compatible /api/state URL")
    return url[:-len("/api/state")]


def actions(settings):
    if any(settings.get(s,{}).get("removed") for s in SOURCES):
        return dict.fromkeys(REQUIRED,False)
    if not connections.is_remote(settings):
        return dict.fromkeys(REQUIRED,True)
    allowed = {}
    for action, sources in REQUIRED.items():
        targets = set()
        for source in sources:
            row=settings.get(source,{})
            if (row.get("mode")!="api" or row.get("access")!="write" or not row.get("peer") or row.get("mapping")
                    or action not in row.get("grants",[])):
                break
            targets.add((root_url(row),row["peer"]))
        else:
            allowed[action] = len(targets)==1
        allowed.setdefault(action,False)
    return allowed


def authorized(request, *, snapshot=False):
    names = ["SUPPLYDESK_WRITEBACK_TOKEN"]
    if snapshot:
        names.append("SUPPLYDESK_READ_TOKEN")
    value = request.headers.get("authorization", "")
    if not value.startswith("Bearer "):
        raise HTTPException(401, "需要访问令牌 / Bearer token required")
    for name in names:
        expected = os.getenv(name, "")
        if expected and expected.isascii() and value.isascii() and hmac.compare_digest(value, "Bearer " + expected):
            return
    raise HTTPException(403, "访问令牌无效或权限不足 / Invalid or insufficient access token")


def direct_local_request(request):
    if not request.client or any(
        key in {"forwarded", "via", "x-real-ip"} or key.startswith("x-forwarded-")
        for key in request.headers
    ):
        return False
    try:
        return ipaddress.ip_address(request.client.host).is_loopback
    except ValueError:
        return False


@router.get("/api/writeback/capabilities",include_in_schema=False)
def capabilities(request: WebRequest):
    authorized(request)
    if connections.is_remote(connections.load()):
        raise HTTPException(409,"目标须直接管理本机三库 / Write-back target must use its own three databases")
    return {"application":"supply-desk","version":1,"instance":instance_id(),"direct":True,"actions":sorted(REQUIRED)}


def exchange(url, key, *, method="GET", body=None, peer=None):
    headers={"Accept":"application/json","Authorization":"Bearer "+key}
    if body is not None:
        headers.update({"Content-Type":"application/json","X-SupplyDesk-Writeback":"1","X-SupplyDesk-Instance":peer})
    request=Request(url,method=method,data=body,headers=headers)
    try:
        with build_opener(ProxyHandler({}),connections.NoRedirect()).open(request,timeout=12 if body else 5) as res:
            status=res.status
            raw=res.read(LIMIT+1)
        if len(raw)>LIMIT:
            raise ValueError
        result=json.loads(raw)
        if not isinstance(result,dict):
            raise ValueError
        return status,result
    except HTTPError as exc:
        code=exc.code
        exc.close()
        if code in (401,403,404,409,422):
            raise HTTPException(code,f"目标服务返回 HTTP {code} / Target rejected the request") from None
        raise HTTPException(502,f"目标服务返回 HTTP {code} / Invalid target response") from None
    except (OSError,URLError,TransportError,ValueError,TypeError):
        raise HTTPException(502,"无法确认目标响应，请先刷新核对 / Target response unconfirmed; refresh before retrying") from None


def probe(row, key=None):
    if key is None:
        _,key=connections.endpoint(row)
    if not key:
        raise HTTPException(422,"写回需要目标端颁发的令牌 / A target-issued writer token is required")
    _,meta=exchange(root_url(row)+"/api/writeback/capabilities",key)
    instance=meta.get("instance")
    if (meta.get("application")!="supply-desk" or meta.get("version")!=1 or meta.get("direct") is not True
            or not isinstance(instance,str) or not re.fullmatch(r"[a-f0-9]{20}",instance) or instance==instance_id()
            or not isinstance(meta.get("actions"),list) or not any(a in meta["actions"] for a in REQUIRED)):
        raise HTTPException(409,"目标未通过兼容性或实例校验 / Incompatible, indirect or self-referential target")
    return instance,[action for action in REQUIRED if action in meta["actions"]]


def command(method,path):
    fixed=PATHS.get((method,path))
    if fixed:
        return fixed,path
    match=re.fullmatch(r"/api/orders/([^/]{1,120})/correct",path)
    if method=="POST" and match and match[1] not in (".",".."):
        return "correction","/api/orders/"+quote(match[1],safe="")+"/correct"
    return None,path


def valid_receipt(action, draft, path, result):
    if action == "count":
        return (result.get("lot_id") == draft.lot_id and type(result.get("qty")) is int
                and result["qty"] == draft.counted_qty)
    if action == "quote":
        if result.get("sku") != draft.sku or result.get("supplier_id") != draft.supplier_id:
            return False
        # FastAPI can serialize Decimal as either a JSON number or a decimal string.
        try:
            price = Decimal(str(result.get("unit_price")))
            return price.is_finite() and price == draft.unit_price
        except InvalidOperation:
            return False
    document = result.get("id")
    if not isinstance(document, str) or not document.strip() or len(document) > 120:
        return False
    if action == "location":
        return document == draft.id
    if action == "correction":
        return document == unquote(path.split("/")[-2])
    return True  # New receipt and order IDs are assigned by the target.


def forward(settings,action,method,path,body):
    from . import domain,service,stock_control
    models={"quote":service.QuoteEdit,"count":stock_control.Count,"order":domain.Order,"receipt":domain.Receipt,
            "correction":domain.Correction,"location":domain.Location}
    try:
        draft=models[action].model_validate_json(body)
    except ValidationError:
        raise HTTPException(422,"业务字段无效 / Invalid business command") from None
    seen=set()
    for source in REQUIRED[action]:
        row=settings[source]
        _,key=connections.endpoint(row)
        address=(root_url(row),key)
        if address not in seen:
            instance,grants=probe(row,key)
            if instance!=row["peer"]:
                raise HTTPException(409,"目标实例已更换，请重新授权 / Target instance changed; reconnect")
            if action not in grants:
                raise HTTPException(403,"远端未授权此操作 / Target does not grant this action")
        seen.add(address)
    owner=settings[OWNER[action]]
    _,key=connections.endpoint(owner)
    status, result=exchange(root_url(owner)+path,key,method=method,body=draft.model_dump_json().encode(),peer=owner["peer"])
    expected={"quote":("sku","supplier_id","unit_price"),"count":("lot_id","qty")}.get(action,("id",))
    if status not in (200, 201) or not valid_receipt(action, draft, path, result):
        raise HTTPException(502,"目标未返回有效回执，请刷新核对 / Invalid receipt; refresh to verify")
    return JSONResponse({k:result[k] for k in expected},status_code=status)


async def intercept(request):
    local = direct_local_request(request)
    if request.method not in ("PUT","POST","PATCH","DELETE"):
        if not local:
            path = request.url.path
            if request.method == "GET" and path == "/api/state":
                authorized(request, snapshot=True)
                request.state.peer_snapshot = True
            elif request.method != "GET" or path != "/api/writeback/capabilities":
                raise HTTPException(403, "此接口仅供本机工作台使用 / Local workspace only")
            # The capabilities handler checks the write token itself.
        return None
    action,path=command(request.method,request.url.path)
    if request.headers.get("x-supplydesk-writeback") is not None:
        authorized(request)
        if request.headers.get("x-supplydesk-writeback")!="1" or not action:
            raise HTTPException(403,"此操作不在写回协议内 / Command not permitted by write-back protocol")
        if request.headers.get("x-supplydesk-instance")!=instance_id() or connections.is_remote(connections.load()):
            raise HTTPException(409,"目标实例或绑定已变更 / Target instance or database bindings changed")
        return None  # Normal local route validates and commits under its existing guard.
    # Behind a trusted loopback reverse proxy, non-local callers must use the
    # authenticated command allowlist, including when the requested endpoint
    # is a local administrative action outside that protocol.
    if not local:
        raise HTTPException(403,"外部客户端须使用授权写回协议 / Remote clients must use authenticated write-back")
    if not action:
        return None
    async with connections.change_lock:
        settings=connections.load()
        external=connections.is_remote(settings)
        token=request.headers.get("x-supplydesk-target")
        if (token is not None or external) and token!=target_signature(settings):
            raise HTTPException(409,"数据绑定已变更或缺少来源标识，请刷新 / Refresh the binding before writing")
        if not external:
            return None
        if not actions(settings)[action]:
            raise HTTPException(409,"当前来源组合未授权此写入 / Source combination does not authorize this operation")
        body=await request.body()
        if len(body)>LIMIT:
            raise HTTPException(413,"Business command too large")
        return await run_in_threadpool(forward,settings,action,request.method,path,body)
