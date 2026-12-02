"""Read-only quote lookup and repeatable evidence-trace evaluation."""
import json
import re
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field

from . import ai_connections, domain, quote_versions
from .decision_records import Draft,Id,Quantity,writable_target

router=APIRouter(prefix="/api/decision/quote-check")


class Query(Draft):
    sku: Id
    supplier_id: Id
    quantity: Quantity
    as_of: date
    purchase_id: UUID | None = None


def resolve(versions,query):
    candidates=[v for v in versions if v["sku"]==query.sku and v["supplier_id"]==query.supplier_id and v["status"]=="approved"]
    v=quote_versions.active_version(candidates,query.as_of)
    trace=dict(status="no_version",sku=query.sku,supplier_id=query.supplier_id,quantity=query.quantity,
               as_of=query.as_of.isoformat(),version_id=None,revision=None,source=None,locator=None,tier_min=None,
               basis=None,pack_size=None,billed_units=None,price=None,currency=None,goods_amount=None)
    if not v:return trace
    tiers=[r for r in v.get("tiers",[]) if r["min_qty"]<=query.quantity]
    tier=max(tiers,key=lambda r:r["min_qty"]) if tiers else {"min_qty":1,"unit_price":v["unit_price"]}
    qty=query.quantity;key="tiers" if tiers else "unit_price"
    evidence=v.get("evidence",{}).get(key) or {}
    locator=(str(evidence.get("sheet",""))+"!"+str(evidence["cell"])) if evidence.get("cell") else (evidence.get("text") or key)
    trace.update(version_id=v["id"],revision=v["revision"],source=v["source_name"],locator=locator,
                 price_source=evidence.get("source_name") or v["source_name"],inherited=bool(evidence.get("inherited")),
                 tier_min=tier["min_qty"],basis=v["price_basis"],pack_size=v.get("pack_size"),price=tier["unit_price"],currency=v["currency"],
                 effective_from=v.get("effective_from") or v["observed_on"],effective_to=v.get("effective_to"),moq=v.get("moq"))
    if v.get("moq") is not None and qty<v["moq"]:trace["status"]="below_moq";return trace
    if v.get("pack_size") and qty%v["pack_size"]:trace["status"]="not_whole_pack";return trace
    if not v.get("pack_size") or not v.get("moq"):trace["status"]="terms_pending";return trace
    units=qty if v["price_basis"]=="unit" else qty//v["pack_size"]
    trace.update(status="applicable",billed_units=units,goods_amount=format(Decimal(str(tier["unit_price"]))*units,".2f"))
    return trace


@router.post("/resolve",dependencies=[Depends(writable_target)])
def lookup(query:Query):
    if query.purchase_id:
        with domain.connect("inventory") as db:
            row=db.execute("""SELECT sku,supplier_id,qty,(created_at AT TIME ZONE 'Asia/Hong_Kong')::date AS order_date
                FROM purchase_lines WHERE id=%s""",(query.purchase_id,)).fetchone()
            if not row or (row["sku"],row["supplier_id"],row["qty"],row["order_date"])!=(query.sku,query.supplier_id,query.quantity,query.as_of):
                raise HTTPException(409,"订单条件与所选采购行不符。 / The request does not match the PO line.")
    with domain.connect("supply") as db:
        return resolve(quote_versions.history(db,query.sku,query.supplier_id),query)


def chat_lookup(question,state):
    """The chat and the structured lookup use the same authoritative resolver."""
    from . import connections,writeback
    en=question.lang=="en"
    with connections.settings_io:
        settings=connections.load()
        if connections.is_remote(settings) or state.get("write_target")!=writeback.target_signature(settings):
            return "Open a local PO to verify quote provenance." if en else "请切回本机台账后核对适用报价。"
        with domain.connect("inventory") as db:
            rows=db.execute("SELECT id,po_number,line_number,sku,supplier_id,qty,(created_at AT TIME ZONE 'Asia/Hong_Kong')::date AS day FROM purchase_lines WHERE sku=%s",(question.sku,)).fetchall()
        def contains(v):
            return re.search(r"(?<![a-zA-Z0-9_-])"+re.escape(str(v))+r"(?![a-zA-Z0-9_-])",question.question,re.I)
        where=[r for r in rows if contains(r["id"]) or contains(r["po_number"])]
        line=re.search(r"(?:第\s*(\d+)\s*行|\bline\s+(\d+)\b)",question.question,re.I)
        if line:where=[r for r in where if r["line_number"]==int(line[1] or line[2])]
        named={p["id"] for p in state.get("locations",[]) if p.get("kind")=="supplier" and contains(p["id"])}
        if named:where=[r for r in where if r["supplier_id"] in named]
        if len(where)!=1:
            return ("Include the exact PO number and line (and supplier if needed), or select it under Procurement decisions → Quote applicability."
              if en else "请注明采购单号、行号（若重号再写供应商编号），或到「采购决策 → 适用报价助手」选取采购行。")
        p=where[0];r=lookup(Query(sku=p["sku"],supplier_id=p["supplier_id"],quantity=p["qty"],as_of=p["day"],purchase_id=p["id"]))
        first=f'{p["po_number"]} / {p["line_number"]} · {p["supplier_id"]} · {p["sku"]} × {p["qty"]} · {p["day"]}'
        status={"no_version":"该日无已批准的有效报价","terms_pending":"起订量或包装条件待确认，不能确认金额","below_moq":"低于起订量","not_whole_pack":"数量不符合整包要求","applicable":"报价适用"}[r["status"]]
        parts=[first,r["status"] if en else status]
        if r["source"]:parts.append(f'{r["source"]} · v{r["revision"]} · {r["price_source"]} / {r["locator"]}')
        if r["goods_amount"]:
            parts.append((f'Break ≥ {r["tier_min"]} · billing basis: {r["basis"]} · pack of {r["pack_size"]}' if en else
              f'数量档 ≥ {r["tier_min"]} 件 · {"按包" if r["basis"]=="pack" else "按件"} · 每包 {r["pack_size"]} 件'))
            parts.append(f'{r["billed_units"]} × {r["price"]} = {r["currency"]} {r["goods_amount"]}'+(" (goods only)" if en else "（货款）"))
        return "\n".join(parts)


# Four sources deliberately produce the same goods total in several cases. Assertions below
# are authored from the fixture documents; expected values are not computed by resolve().
def examples():
    def version(id,rev,supplier,start,end,unit,pack,base,tier,cell,status="approved"):
        return dict(id=id,revision=rev,sku="VALVE-50",supplier_id=supplier,effective_from=start,effective_to=end,
          observed_on=start,status=status,unit_price=base,price_basis=unit,pack_size=pack,moq=10,
          currency="HKD",tiers=[dict(min_qty=100,unit_price=tier)],source_name=f"quote-{id}.xlsx",
          evidence={"unit_price":{"sheet":"Offer","cell":"C3"},"tiers":{"sheet":"Offer","cell":cell}})
    versions=[version(11,1,"A","2026-09-01",None,"unit",1,"10.00","8.00","H3"),
      version(12,2,"A","2026-11-01","2026-11-30","pack",10,"100.00","80.00","H9"),
      version(13,3,"A","2026-11-03",None,"unit",1,"6.00","5.00","C9","draft"),
      version(21,1,"B","2026-11-01",None,"unit",1,"9.00","8.00","H5")]
    def case(id,supplier,day,qty,expected):
        return dict(id=id,query=Query(sku="VALVE-50",supplier_id=supplier,quantity=qty,as_of=day),expected=expected)
    def ok(id,rev,sup,tier,basis,pack,billed,cell,price,total):
        return dict(status="applicable",sku="VALVE-50",supplier_id=sup,version_id=id,revision=rev,source=f"quote-{id}.xlsx",
          locator="Offer!"+cell,tier_min=tier,basis=basis,pack_size=pack,billed_units=billed,price=price,currency="HKD",goods_amount=total)
    cases=[case("old-version","A","2026-10-31",120,ok(11,1,"A",100,"unit",1,120,"H3","8.00","960.00")),
      case("pack-and-tier","A","2026-11-05",120,ok(12,2,"A",100,"pack",10,12,"H9","80.00","960.00")),
      case("supplier","B","2026-11-05",120,ok(21,1,"B",100,"unit",1,120,"H5","8.00","960.00")),
      case("base-before-tier","A","2026-11-05",90,ok(12,2,"A",1,"pack",10,9,"C3","100.00","900.00")),
      case("expired","A","2026-12-01",120,dict(status="no_version",supplier_id="A",sku="VALVE-50",version_id=None,goods_amount=None))]
    return versions,cases


def evaluate(expected,actual):
    actual=actual if isinstance(actual,dict) else {}
    missing=[]
    for k,want in expected.items():
        a=actual.get(k)
        if k not in actual:missing.append(k);continue
        if k in ("price","goods_amount") and want is not None:
            try:equal=Decimal(str(want))==Decimal(str(a))
            except (InvalidOperation,ValueError):equal=False
        else:equal=type(want)==type(a) and want==a
        if not equal:missing.append(k)
    return missing


class Eval(Draft):
    mode: Literal["local","configured"]="local"
    expected_model: str | None=Field(default=None,max_length=96)


@router.post("/evaluate")
def run_evaluation(request:Eval):
    versions,cases=examples()
    if request.mode=="local":
        label="OpeVision · local"; outputs={c["id"]:resolve(versions,c["query"]) for c in cases}
    else:
        config=ai_connections.current()
        if ai_connections.provider(config)=="local" or ai_connections.model_scope(config)!=request.expected_model:
            raise HTTPException(409,"请核对当前模型连接。 / Check the configured model.")
        label=config["model"]
        prompt=("Apply only the matching supplier/SKU and approved revisions. At the order date use the latest effective start, "
          "then highest revision; expiration does not reactivate an earlier version. Tiers are minimum base units. "
          "Select the highest eligible break, else tier_min=1. Pack prices bill quantity/pack_size. "
          "Return a JSON object keyed by case id. Each value must include status applicable/no_version, sku, supplier_id, "
          "version_id, revision, source (file name), locator (Sheet!Cell), tier_min, basis (unit/pack), pack_size, billed_units, "
          "price, currency, goods_amount (goods only). Use nulls for unavailable fields. No commentary.")
        payload={"quotes":versions,"cases":[{"id":c["id"],**c["query"].model_dump(mode="json")} for c in cases]}
        raw=ai_connections.chat(config,[{"role":"system","content":prompt},{"role":"user","content":json.dumps(payload)}],max_tokens=1800)
        try:
            result=json.loads(raw.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip())
        except (ValueError,AttributeError):result=None
        outputs=result if isinstance(result,dict) else {}
    results=[]
    for c in cases:
        actual=outputs.get(c["id"]); bad=evaluate(c["expected"],actual)
        results.append({"id":c["id"],"query":c["query"].model_dump(mode="json"),"passed":not bad,"differences":bad,"expected":c["expected"],"actual":actual})
    return {"suite":"procurement-quote-trace-v1","model":label,"results":results}
