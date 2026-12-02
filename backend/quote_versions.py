"""Approved supplier quotes, their original evidence, and date-aware catalogue prices."""
import hashlib
import json
from datetime import date, datetime, timezone, timedelta
from decimal import Decimal
from typing import Annotated, Literal
from urllib.parse import quote as urlquote

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, model_validator

from . import domain

router = APIRouter(prefix="/api/quote-versions")
HK = timezone(timedelta(hours=8))
MONEY = Annotated[Decimal, Field(gt=0,max_digits=12,decimal_places=2)]
COUNT = Annotated[int, Field(strict=True,ge=1,le=1_000_000_000)]
CODE = Annotated[str,Field(min_length=1,max_length=120,pattern=r"^[^\x00]+$")]
TERMS = ("unit_price","currency","moq","pack_size","price_basis","freight","freight_amount",
         "effective_from","effective_to","tiers")
SCHEMA = """
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND
             table_name='quotes' AND column_name='unit_price' AND numeric_scale=2) THEN
    ALTER TABLE quotes ALTER COLUMN unit_price TYPE numeric(30,18);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND
             table_name='quote_tiers' AND column_name='unit_price' AND numeric_scale=2) THEN
    ALTER TABLE quote_tiers ALTER COLUMN unit_price TYPE numeric(30,18);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS quote_sources(
    sha256 text PRIMARY KEY, contents bytea NOT NULL);
CREATE TABLE IF NOT EXISTS quote_versions(
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku text NOT NULL REFERENCES products, supplier_id text NOT NULL REFERENCES locations,
    revision integer NOT NULL, snapshot jsonb NOT NULL, evidence jsonb NOT NULL,
    observed_on date NOT NULL, effective_from date, effective_to date, source_type text NOT NULL,
    source_name text NOT NULL, source_hash text REFERENCES quote_sources,
    confirmation text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(sku,supplier_id,revision), UNIQUE(sku,supplier_id,confirmation));
CREATE TABLE IF NOT EXISTS quote_publications(
    sku text NOT NULL, supplier_id text NOT NULL, version_id bigint REFERENCES quote_versions,
    PRIMARY KEY(sku,supplier_id));
"""


def today():
    return datetime.now(HK).date()


class Tier(BaseModel):
    min_qty: Annotated[int,Field(strict=True,ge=2,le=1_000_000)]
    unit_price: MONEY


class Terms(BaseModel):
    unit_price: MONEY
    currency: Annotated[str,Field(pattern=r"^[A-Z]{3}$")] = "HKD"
    moq: COUNT | None = None
    pack_size: COUNT | None = None
    price_basis: Literal["unit","pack"] = "unit"
    freight: Literal["unknown","included","extra"] = "unknown"
    freight_amount: Annotated[Decimal,Field(ge=0,max_digits=12,decimal_places=2)] | None = None
    effective_from: date | None = None
    effective_to: date | None = None
    tiers: list[Tier] = Field(default_factory=list,max_length=100)

    @model_validator(mode="after")
    def check_terms(self):
        if self.effective_to and self.effective_to < (self.effective_from or today()):
            raise ValueError("截止日期早于生效日期 / End precedes start.")
        if self.price_basis=="pack" and self.pack_size is None:
            raise ValueError("按包装报价需填每包装件数 / Pack size is required.")
        if self.freight!="extra" and self.freight_amount is not None:
            raise ValueError("仅另计运费时填金额 / Enter freight amount only for extra freight.")
        if len({t.min_qty for t in self.tiers}) != len(self.tiers):
            raise ValueError("阶梯门槛重复 / Duplicate quantity break.")
        return self

    def canonical(self):
        values=self.model_dump(mode="json",include=set(TERMS))
        values["unit_price"]=format(self.unit_price,".2f")
        if self.freight_amount is not None:
            values["freight_amount"]=format(self.freight_amount,".2f")
        values["tiers"]=[{"min_qty":t.min_qty,"unit_price":format(t.unit_price,".2f")}
                         for t in sorted(self.tiers,key=lambda t:t.min_qty)]
        return values


class Review(Terms):
    sku: CODE
    supplier_id: CODE
    source_name: str = Field(default="人工报价 / Manual quote",max_length=200,pattern=r"^[^\x00\r\n]*$")
    source_text: str = Field(default="",max_length=4000,pattern=r"^[^\x00]*$")
    quantity: COUNT = 1


class Confirm(Review):
    token: Annotated[str,Field(pattern=r"^[a-f0-9]{64}$")]


def fingerprint(value):
    raw=json.dumps(value,default=str,ensure_ascii=False,sort_keys=True,separators=(",",":")).encode()
    return hashlib.sha256(raw).hexdigest()


def decorate(row):
    item=dict(row)
    item.update(item.pop("snapshot"))
    evidence=item["evidence"]
    for entry in evidence.values():
        if "text_ref" in entry:
            entry["text"]=evidence.get(entry.pop("text_ref"),{}).get("text","")
    for key in ("created_at","observed_on"):
        item[key]=item[key].isoformat()
    item["status"]="approved"
    item["source_url"]=f"/api/quote-versions/{item['id']}/source" if item.pop("source_hash",None) else None
    item.pop("confirmation",None)
    return item


def history(db,sku,supplier_id):
    rows=db.execute("SELECT * FROM quote_versions WHERE sku=%s AND supplier_id=%s ORDER BY revision DESC",
                    (sku,supplier_id)).fetchall()
    return [decorate(row) for row in rows]


def active_version(versions,as_of):
    day=as_of.isoformat() if isinstance(as_of,date) else as_of
    candidates=[v for v in versions if (v.get("effective_from") or v["observed_on"])<=day]
    if not candidates:
        return None
    active=max(candidates,key=lambda v:(v.get("source_type")!="baseline",
                                       v.get("effective_from") or v["observed_on"],v["revision"]))
    return None if active.get("effective_to") and active["effective_to"]<day else active


def store_version(db,sku,supplier_id,revision,terms,evidence,source_type,source_name,*,source_hash=None,confirmation=None):
    # Repeated manual source text is referenced within this immutable revision.
    seen={}
    evidence={key:dict(entry) for key,entry in evidence.items()}
    for key,entry in evidence.items():
        text=entry.get("text")
        if text and text in seen:
            entry.pop("text")
            entry["text_ref"]=seen[text]
        elif text:
            seen[text]=key
    row=db.execute("""INSERT INTO quote_versions(sku,supplier_id,revision,snapshot,evidence,observed_on,
        effective_from,effective_to,source_type,source_name,source_hash,confirmation)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
        (sku,supplier_id,revision,Jsonb(terms),Jsonb(evidence),today(),terms["effective_from"],
         terms["effective_to"],source_type,source_name,source_hash,confirmation)).fetchone()
    return decorate(row)


def catalogue_price(value):
    # Eighteen fractional digits cover even a cent per billion-unit pack.
    price=format(Decimal(value),".18f").rstrip("0")
    whole, fraction=price.split(".")
    return whole+"."+fraction.ljust(2,"0")


def catalogue(db,sku,supplier):
    row=db.execute("SELECT unit_price,currency FROM quotes WHERE sku=%s AND supplier_id=%s",(sku,supplier)).fetchone()
    if not row:
        return None
    tiers=db.execute("SELECT min_qty,unit_price FROM quote_tiers WHERE sku=%s AND supplier_id=%s ORDER BY min_qty",
                     (sku,supplier)).fetchall()
    terms=Terms(unit_price=1,currency=row["currency"]).canonical()
    terms["unit_price"]=catalogue_price(row["unit_price"])
    terms["tiers"]=[{"min_qty":r["min_qty"],"unit_price":catalogue_price(r["unit_price"])} for r in tiers]
    return terms


def baseline(db,sku,supplier,persist=False):
    versions=history(db,sku,supplier)
    if versions:
        return versions
    terms=catalogue(db,sku,supplier)
    if not terms:
        return []
    name="迁入时现行价 / Existing catalogue"
    evidence={k:{"value":v,"source_name":name} for k,v in terms.items() if v is not None}
    if persist:
        saved=store_version(db,sku,supplier,1,terms,evidence,"baseline",name)
        set_publication(db,sku,supplier,saved["id"])
        return [saved]
    return [{**terms,"id":None,"revision":1,"sku":sku,"supplier_id":supplier,"observed_on":today().isoformat(),
             "status":"approved","source_type":"baseline","source_name":name,"source_url":None,"evidence":evidence}]


def initialize(db):
    # 0.3.1 retained the approved pack version but could delete its catalogue projection.
    for row in db.execute("""SELECT p.sku,p.supplier_id FROM quote_publications p
        JOIN quote_versions v ON v.id=p.version_id LEFT JOIN quotes q ON (q.sku,q.supplier_id)=(p.sku,p.supplier_id)
        WHERE q.sku IS NULL AND v.snapshot->>'price_basis'='pack'""").fetchall():
        versions=history(db,row["sku"],row["supplier_id"])
        publish(db,row["sku"],row["supplier_id"],active_version(versions,today()))
    missing=db.execute("""SELECT q.sku,q.supplier_id FROM quotes q WHERE NOT EXISTS(
        SELECT 1 FROM quote_versions v WHERE v.sku=q.sku AND v.supplier_id=q.supplier_id)""").fetchall()
    for row in missing:
        baseline(db,row["sku"],row["supplier_id"],True)


def set_publication(db,sku,supplier,version_id):
    db.execute("""INSERT INTO quote_publications VALUES (%s,%s,%s) ON CONFLICT(sku,supplier_id)
        DO UPDATE SET version_id=EXCLUDED.version_id""",(sku,supplier,version_id))


def unit_value(version,price):
    return Decimal(str(price))/(version["pack_size"] if version["price_basis"]=="pack" else 1)


def catalogue_values(active):
    if active is None:
        return None
    return {"currency":active["currency"],"unit_price":catalogue_price(unit_value(active,active["unit_price"])),
            "tiers":[{"min_qty":t["min_qty"],"unit_price":catalogue_price(unit_value(active,t["unit_price"]))}
                     for t in active["tiers"]]}


def publish(db,sku,supplier,active):
    live=catalogue_values(active)
    if live is None:
        db.execute("DELETE FROM quotes WHERE sku=%s AND supplier_id=%s",(sku,supplier))
    else:
        db.execute("""INSERT INTO quotes(sku,supplier_id,unit_price,currency) VALUES (%s,%s,%s,%s)
            ON CONFLICT(sku,supplier_id) DO UPDATE SET unit_price=EXCLUDED.unit_price,currency=EXCLUDED.currency""",
            (sku,supplier,live["unit_price"],live["currency"]))
        db.execute("DELETE FROM quote_tiers WHERE sku=%s AND supplier_id=%s",(sku,supplier))
        with db.cursor() as cur:
            cur.executemany("""INSERT INTO quote_tiers(sku,supplier_id,min_qty,unit_price) VALUES (%s,%s,%s,%s)""",
                [(sku,supplier,t["min_qty"],t["unit_price"]) for t in live["tiers"]])
    set_publication(db,sku,supplier,active["id"] if active else None)


def observe_catalogue(db,sku,supplier,versions,current,previous=None):
    """Capture a separately maintained per-unit catalogue before publishing another edit."""
    name="现行价目表独立更新 / Observed catalogue edit"
    expected=catalogue_values(previous)
    if expected and expected["currency"]==current["currency"]:
        terms={k:previous[k] for k in TERMS}
        pack=terms["pack_size"] if terms["price_basis"]=="pack" else 1
        evidence=dict(previous["evidence"])
        if expected["unit_price"]!=current["unit_price"]:
            terms["unit_price"]=format(Decimal(current["unit_price"])*pack,".2f")
            evidence["unit_price"]={"value":terms["unit_price"],"source_name":name}
        if expected["tiers"]!=current["tiers"]:
            terms["tiers"]=[{"min_qty":t["min_qty"],"unit_price":format(Decimal(t["unit_price"])*pack,".2f")}
                            for t in current["tiers"]]
            evidence["tiers"]={"value":terms["tiers"],"source_name":name}
        terms["effective_from"]=today().isoformat()
        evidence["effective_from"]={"value":terms["effective_from"],"source_name":name}
    else:
        terms=current
        evidence={k:{"value":v,"source_name":name} for k,v in current.items()}
    saved=store_version(db,sku,supplier,versions[0]["revision"]+1,terms,evidence,"catalogue",name)
    set_publication(db,sku,supplier,saved["id"])
    return saved


def refresh_dates(db,day=None):
    day=day or today()
    query="""WITH latest AS (SELECT DISTINCT ON (sku,supplier_id) sku,supplier_id,id,effective_to
        FROM quote_versions WHERE coalesce(effective_from,observed_on)<=%s
        ORDER BY sku,supplier_id,(source_type<>'baseline') DESC,coalesce(effective_from,observed_on) DESC,revision DESC)
        SELECT v.sku,v.supplier_id FROM latest v LEFT JOIN quote_publications p USING(sku,supplier_id)
        WHERE p.version_id IS DISTINCT FROM CASE WHEN v.effective_to IS NULL OR v.effective_to>=%s THEN v.id END"""
    if not db.execute(query,(day,day)).fetchone():
        return
    db.execute("LOCK TABLE quotes IN SHARE ROW EXCLUSIVE MODE")
    for key in db.execute(query,(day,day)).fetchall():
        versions=history(db,**key)
        pointer=db.execute("SELECT version_id FROM quote_publications WHERE sku=%s AND supplier_id=%s",
                           (key["sku"],key["supplier_id"])).fetchone()
        formerly=next((v for v in versions if pointer and v["id"]==pointer["version_id"]),None)
        expected=catalogue_values(formerly)
        actual=catalogue(db,key["sku"],key["supplier_id"])
        if actual and (expected is None or any(expected[k]!=actual[k] for k in expected)):
            # A separately maintained SQL price was observed after publication. Keep it on rollover.
            observe_catalogue(db,key["sku"],key["supplier_id"],versions,actual)
            continue
        publish(db,key["sku"],key["supplier_id"],active_version(versions,day))


def public_terms(db):
    return db.execute("""SELECT v.sku,v.supplier_id,v.revision,v.effective_from,v.effective_to,(snapshot->>'moq')::bigint AS moq,
        (snapshot->>'pack_size')::bigint AS pack_size,snapshot->>'freight' AS freight,
        (snapshot->>'freight_amount')::numeric AS freight_amount FROM quote_publications p
        JOIN quote_versions v ON v.id=p.version_id WHERE v.source_type<>'baseline'
        ORDER BY v.sku,v.supplier_id""").fetchall()


def check_pair(db,sku,supplier):
    if not db.execute("""SELECT 1 FROM products p,locations s WHERE p.sku=%s AND s.id=%s AND s.kind='supplier'
        AND NOT EXISTS(SELECT 1 FROM pending_location_keys k WHERE k.location_id=s.id)""",(sku,supplier)).fetchone():
        raise HTTPException(422,"商品或供应商未登记 / Unknown SKU or supplier.")


def ordered(version,qty):
    if not version or version["pack_size"] is None or version["moq"] is None:
        return None
    pack=version["pack_size"]
    return ((max(qty,version["moq"])+pack-1)//pack)*pack


def comparison(previous,proposed,quantity):
    changes=[]
    for field in TERMS:
        old=previous.get(field) if previous else None
        if old!=proposed[field]:
            changes.append({"field":field,"old":old,"new":proposed[field],
                "old_evidence":previous["evidence"].get(field) if previous else None,
                "new_evidence":proposed["evidence"].get(field)})
    reasons=[]
    if previous:
        reasons=[k for k in ("currency","price_basis","pack_size","moq","freight","freight_amount","tiers")
                 if previous[k]!=proposed[k]]
        for v in (previous,proposed):
            if v["moq"] is None:reasons.append("unknown_moq")
            if v["pack_size"] is None:reasons.append("unknown_pack")
            if v["freight"]=="unknown" or (v["freight"]=="extra" and v["freight_amount"] is None):
                reasons.append("unknown_freight")
    pct=None
    if previous and previous["currency"]==proposed["currency"]:
        a=unit_value(previous,previous["unit_price"])
        b=unit_value(proposed,proposed["unit_price"])
        pct=round(float((b/a-1)*100),6)
    qty=ordered(proposed,quantity)
    return {"previous":previous,"proposed":proposed,"changes":changes,"analysis":{
        "unit_change_pct":pct,"old_order_qty":ordered(previous,quantity),"new_order_qty":qty,
        "excess_qty":None if qty is None else qty-quantity,"comparable":bool(previous) and not reasons,
        "reasons":list(dict.fromkeys(reasons))}}


def proposal(db,sku,supplier,terms,evidence,kind,name,quantity,source_hash=None):
    check_pair(db,sku,supplier)
    versions=baseline(db,sku,supplier)
    # Compare with the predecessor as of the new quote's start, excluding later scheduled versions.
    on=terms["effective_from"] or today().isoformat()
    previous=active_version(versions,on)
    revision=versions[0]["revision"]+1 if versions else 1
    new={**terms,"id":None,"revision":revision,"sku":sku,"supplier_id":supplier,"status":"proposed",
         "source_type":kind,"source_name":name,"source_url":None,"evidence":evidence,"observed_on":today().isoformat()}
    review=comparison(previous,new,quantity)
    # Exclude the transient ID of a baseline first encountered after data migration.
    review["token"]=fingerprint([sku,supplier,revision,terms,source_hash,name,evidence,quantity,catalogue(db,sku,supplier),
                                 {k:previous[k] for k in TERMS} if previous else None])
    return review


def accept(db,review,key,source_hash=None):
    new=review["proposed"];sku,supplier=new["sku"],new["supplier_id"]
    baseline(db,sku,supplier,True)
    saved=store_version(db,sku,supplier,new["revision"],{k:new[k] for k in TERMS},
        new["evidence"],new["source_type"],new["source_name"],source_hash=source_hash,confirmation=key)
    versions=history(db,sku,supplier)
    active=active_version(versions,today())
    current=db.execute("SELECT version_id FROM quote_publications WHERE sku=%s AND supplier_id=%s",
                       (sku,supplier)).fetchone()
    if (current or {}).get("version_id")!=(active or {}).get("id"):
        publish(db,sku,supplier,active)
    return saved


def manual_review(db,request):
    terms=request.canonical()
    evidence={k:{"value":v,"source_name":request.source_name,"text":request.source_text} for k,v in terms.items()}
    return proposal(db,request.sku,request.supplier_id,terms,evidence,"manual",request.source_name,request.quantity)


def previous_price_matches(actual, supplied):
    if actual is None or supplied is None:
        return actual is supplied
    # Current clients send the exact projection. Older JSON clients used binary64.
    return actual==supplied or Decimal(str(float(actual)))==supplied


def edit_catalogue(db,change,*,tier=False):
    """Apply the established price editor with its optimistic checks."""
    sku,supplier=change.sku,change.supplier_id
    db.execute("LOCK TABLE quotes IN SHARE ROW EXCLUSIVE MODE")
    refresh_dates(db)
    current=catalogue(db,sku,supplier)
    if current is None:
        raise HTTPException(404 if tier else 409,"报价不存在或已变动，请刷新 / Quote missing or changed.")
    versions=baseline(db,sku,supplier,True)
    previous=active_version(versions,today())
    expected=catalogue_values(previous)
    if expected is None or any(current[k]!=v for k,v in expected.items()):
        previous=observe_catalogue(db,sku,supplier,versions,current,previous)
    terms={k:previous[k] for k in TERMS}
    pack=terms["pack_size"] if terms["price_basis"]=="pack" else 1
    if tier:
        key=change.min_qty
        breaks={r["min_qty"]:Decimal(r["unit_price"]) for r in current["tiers"]}
        if not previous_price_matches(breaks.get(key),change.previous_price):
            raise HTTPException(409,"阶梯价格已变动，请刷新 / Quantity break changed.")
        if change.unit_price is None:
            breaks.pop(key,None)
        else:
            breaks[key]=change.unit_price
        field="tiers"
        value=[{"min_qty":k,"unit_price":format(p*pack,".2f")} for k,p in sorted(breaks.items())]
    else:
        if not previous_price_matches(Decimal(current["unit_price"]),change.previous_price) or current["currency"]!=change.previous_currency:
            raise HTTPException(409,"报价已变动，请刷新 / Quote changed. Refresh first.")
        field="unit_price"
        value=format(change.unit_price*pack,".2f")
    if field=="unit_price" and Decimal(value)>Decimal("9999999999.99") or field=="tiers" and any(
        Decimal(t["unit_price"])>Decimal("9999999999.99") for t in value):
        raise HTTPException(422,"整包报价金额超出限额 / Pack price exceeds the supported amount.")
    if value==terms[field]:
        return
    terms[field]=value
    terms["effective_from"]=today().isoformat()
    source="阶梯报价 / Quantity break editor" if tier else "手工改价 / Price editor"
    evidence={**previous["evidence"],field:{"value":value,"source_name":source},
              "effective_from":{"value":terms["effective_from"],"source_name":source}}
    review=proposal(db,sku,supplier,terms,evidence,"tier" if tier else "manual",source,1)
    accept(db,review,review["token"])


async def local_read(x_supplydesk_target: Annotated[str | None,Header()]=None):
    from . import connections,writeback
    async with connections.change_lock:
        settings=connections.load()
        if connections.is_remote(settings) or (x_supplydesk_target is not None and
                                              x_supplydesk_target!=writeback.target_signature(settings)):
            raise HTTPException(409,"请刷新并核对本机数据源 / Refresh and verify the local source.")
        yield


async def local_write(x_supplydesk_target: Annotated[str,Header()]):
    async for _ in local_read(x_supplydesk_target):
        yield


@router.get("",dependencies=[Depends(local_read)])
def read(sku:CODE,supplier_id:CODE):
    with domain.connect("supply") as db:
        rows=baseline(db,sku,supplier_id)
    return {"today":today().isoformat(),"versions":rows,"live_revision":(active_version(rows,today()) or {}).get("revision")}


@router.post("/preview",dependencies=[Depends(local_read)])
def preview(request:Review):
    with domain.connect("supply") as db:
        return manual_review(db,request)


@router.post("/confirm",dependencies=[Depends(local_write)])
def confirm(request:Confirm):
    with domain.connect("supply") as db:
        db.execute("LOCK TABLE quotes IN SHARE ROW EXCLUSIVE MODE")
        existing=db.execute("SELECT * FROM quote_versions WHERE sku=%s AND supplier_id=%s AND confirmation=%s",
                            (request.sku,request.supplier_id,request.token)).fetchone()
        if existing:
            saved=decorate(existing)
            if any(saved[k]!=v for k,v in request.canonical().items()) or saved["source_name"]!=request.source_name or saved["evidence"]["unit_price"].get("text")!=request.source_text:
                raise HTTPException(409,"请重新审核报价 / Review the quote again.")
            versions=history(db,request.sku,request.supplier_id)
            return {**comparison(active_version([v for v in versions if v["revision"]<saved["revision"]],
                saved["effective_from"] or saved["observed_on"]),saved,request.quantity),"token":request.token}
        review=manual_review(db,request)
        if review["token"]!=request.token:
            raise HTTPException(409,"报价或条款已变动，请重新审核 / Quote changed. Review again.")
        review["proposed"]=accept(db,review,request.token)
        return review


@router.get("/compare",dependencies=[Depends(local_read)])
def compare(sku:CODE,supplier_id:CODE,old_id:int,new_id:int,quantity:int=1):
    if quantity<1 or quantity>1_000_000_000 or old_id==new_id:
        raise HTTPException(422,"请输入有效数量并选择两个版本 / Choose two distinct versions and a valid quantity.")
    with domain.connect("supply") as db:
        rows={v["id"]:v for v in history(db,sku,supplier_id)}
    if old_id not in rows or new_id not in rows:
        raise HTTPException(404,"Unknown quote version")
    return comparison(rows[old_id],rows[new_id],quantity)


@router.get("/{version_id}/source",dependencies=[Depends(local_read)])
def download_source(version_id:int):
    with domain.connect("supply") as db:
        row=db.execute("""SELECT v.source_name,s.contents FROM quote_versions v JOIN quote_sources s
            ON v.source_hash=s.sha256 WHERE v.id=%s""",(version_id,)).fetchone()
    if not row:
        raise HTTPException(404,"此版本无 Excel 原件 / No workbook for this version.")
    name=row["source_name"] or "quote.xlsx"
    return Response(bytes(row["contents"]),media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition":"attachment; filename*=UTF-8''"+urlquote(name,safe="")})
