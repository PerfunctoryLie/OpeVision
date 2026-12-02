"""Item requirements, agreed PO specifications and human receiving evidence. No stock postings."""
import base64
import binascii
import struct
import zlib
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.types.json import Jsonb
from pydantic import Field, StringConstraints

from . import domain
from .decision_records import Draft, Id, writable_target

router = APIRouter(prefix="/api/decision/receiving", dependencies=[Depends(writable_target)])
FIELDS = ("kind","size","pressure","material","connection","quantity")
Text = Annotated[str,StringConstraints(strip_whitespace=True,max_length=2000,pattern=r"^[^\x00]*$")]
Term = Annotated[str,StringConstraints(strip_whitespace=True,max_length=160,pattern=r"^[^\x00]*$")]


class Requirements(Draft):
    kind: Term = ""
    size: Term = ""
    pressure: Term = ""
    material: Term = ""
    connection: Term = ""
    quantity: Annotated[int, Field(strict=True,ge=1,le=1000000)] | None = None
    extra: Text = ""


class RFQ(Draft):
    id: UUID
    sku: Id
    version: Annotated[int, Field(strict=True,ge=0)]
    description: Text
    fields: Requirements


class Bind(Draft):
    purchase_id: UUID
    rfq_id: UUID
    rfq_version: Annotated[int, Field(strict=True,ge=1)]
    previous: Annotated[int, Field(strict=True,ge=0)]


class Inspection(Draft):
    id: UUID
    receipt_id: Id
    result: Literal["pass","hold","reject"]
    checked: list[Literal["kind","size","pressure","material","connection","quantity"]] = Field(max_length=6)
    spec_versions: dict[str,int] = Field(max_length=200)
    observation: Text
    cause: Text = ""
    method: Text = ""
    action: Text = ""
    inspector: Id
    photo: str = Field(default="",max_length=4_800_000)


def initialize():
    with domain.connect("inventory") as db:
        db.execute("""CREATE TABLE IF NOT EXISTS rfq_records(id uuid PRIMARY KEY,sku text NOT NULL,
          version int NOT NULL,description text NOT NULL,fields jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());
          CREATE TABLE IF NOT EXISTS po_spec_records(purchase_id uuid NOT NULL REFERENCES purchase_lines,version int NOT NULL,
          rfq_id uuid NOT NULL REFERENCES rfq_records,rfq_version int NOT NULL,fields jsonb NOT NULL,description text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(purchase_id,version));
          CREATE TABLE IF NOT EXISTS receiving_checks(id uuid PRIMARY KEY,receipt_id text NOT NULL REFERENCES lots,
          result text NOT NULL,checked jsonb NOT NULL,spec_versions jsonb NOT NULL,observation text NOT NULL,
          cause text NOT NULL,method text NOT NULL,action text NOT NULL,inspector text NOT NULL,
          photo bytea,created_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS receiving_checks_receipt ON receiving_checks(receipt_id);""")


def incomplete(v):
    missing = [k for k in FIELDS if not v.get(k)]
    if v.get("material","").strip().lower() in ("不锈钢","stainless","stainless steel","钢","steel") and "material" not in missing:
        missing.append("material")
    return missing


@router.get("/rfqs")
def rfqs(sku: Id):
    with domain.connect("inventory") as db:
        rows=db.execute("SELECT * FROM rfq_records WHERE sku=%s ORDER BY updated_at DESC,id",(sku,)).fetchall()
        bindings=db.execute("""SELECT DISTINCT ON(p.purchase_id) p.* FROM po_spec_records p
          JOIN purchase_lines l ON l.id=p.purchase_id WHERE l.sku=%s ORDER BY p.purchase_id,p.version DESC""",(sku,)).fetchall()
        return {"rows":[{**r,"missing":incomplete(r["fields"])} for r in rows],"bindings":bindings}


@router.put("/rfqs")
def save_rfq(d: RFQ):
    with domain.connect("supply") as supply:
        if not supply.execute("SELECT 1 FROM products WHERE sku=%s",(d.sku,)).fetchone():
            raise HTTPException(404,"Unknown SKU / 商品不存在")
    with domain.connect("inventory") as db:
        if not d.description and not any(d.fields.model_dump().values()):raise HTTPException(422,"请先描述采购需求 / Describe the requirement")
        if d.version:
            row=db.execute("""UPDATE rfq_records SET description=%s,fields=%s,version=version+1,updated_at=clock_timestamp()
              WHERE id=%s AND version=%s AND sku=%s RETURNING version""",(d.description,Jsonb(d.fields.model_dump()),d.id,d.version,d.sku)).fetchone()
        else:
            row=db.execute("""INSERT INTO rfq_records(id,sku,version,description,fields) VALUES (%s,%s,1,%s,%s)
              ON CONFLICT DO NOTHING RETURNING version""",(d.id,d.sku,d.description,Jsonb(d.fields.model_dump()))).fetchone()
        if not row:
            row=db.execute("""SELECT version FROM rfq_records WHERE id=%s AND sku=%s AND version=%s
              AND description=%s AND fields=%s""",(d.id,d.sku,d.version+1,d.description,Jsonb(d.fields.model_dump()))).fetchone()
        if not row:raise HTTPException(409,"需求已变更，请重读。 / Requirement changed; reload.")
        return {**row,"id":d.id,"missing":incomplete(d.fields.model_dump())}


@router.post("/specs")
def bind_spec(d: Bind):
    with domain.connect("inventory") as db:
        po=db.execute("SELECT sku FROM purchase_lines WHERE id=%s FOR UPDATE",(d.purchase_id,)).fetchone()
        rfq=db.execute("SELECT * FROM rfq_records WHERE id=%s FOR SHARE",(d.rfq_id,)).fetchone()
        if not po or not rfq or po["sku"]!=rfq["sku"]:raise HTTPException(422,"请选择同一商品的采购行与需求。 / Match the PO and RFQ item.")
        if incomplete(rfq["fields"]):raise HTTPException(422,"请先补齐规格。 / Complete the specification first.")
        prev=db.execute("SELECT coalesce(max(version),0) AS v FROM po_spec_records WHERE purchase_id=%s",(d.purchase_id,)).fetchone()["v"]
        if rfq["version"]!=d.rfq_version or prev!=d.previous:raise HTTPException(409,"规格已变更，请重读。 / Specification changed; reload.")
        db.execute("""INSERT INTO po_spec_records(purchase_id,version,rfq_id,rfq_version,fields,description)
         VALUES (%s,%s,%s,%s,%s,%s)""",(d.purchase_id,prev+1,d.rfq_id,rfq["version"],Jsonb(rfq["fields"]),rfq["description"]))
        return {"version":prev+1}


def linked(db,receipt):
    return db.execute("""SELECT l.id,l.po_number,l.line_number,l.qty,sum(r.qty)::int AS linked_qty,
      s.version AS spec_version,s.fields,s.description FROM po_receipts r JOIN purchase_lines l ON l.id=r.purchase_id
      LEFT JOIN LATERAL(SELECT * FROM po_spec_records WHERE purchase_id=l.id ORDER BY version DESC LIMIT 1) s ON true
      WHERE r.receipt_id=%s GROUP BY l.id,s.version,s.fields,s.description ORDER BY l.po_number,l.line_number""",(receipt,)).fetchall()


def specs(lines):return {str(r["id"]):r["spec_version"] or 0 for r in lines}


@router.get("/lot")
def lot(code: Annotated[str,Query(min_length=1,max_length=120)]):
    with domain.connect("inventory") as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        r=db.execute("SELECT receipt_id,lot_id,sku,supplier_id,warehouse_id,received_qty FROM lots WHERE receipt_id=%s OR lot_id=%s",(code,code)).fetchone()
        if not r:raise HTTPException(404,"未找到该批次或收货单。 / Lot or receipt not found.")
        cases=db.execute("""SELECT c.id,c.receipt_id,l.lot_id,l.supplier_id,c.result,c.checked,c.spec_versions,c.observation,c.cause,
          c.method,c.action,c.inspector,c.photo IS NOT NULL AS has_photo,c.created_at,
          (SELECT coalesce(jsonb_agg(jsonb_build_object('po_number',p.po_number,'line_number',p.line_number,
            'version',v.rev::int,'fields',s.fields) ORDER BY p.po_number,p.line_number),'[]'::jsonb)
           FROM jsonb_each_text(c.spec_versions) v(id,rev) JOIN purchase_lines p ON p.id=v.id::uuid
           LEFT JOIN po_spec_records s ON s.purchase_id=p.id AND s.version=v.rev::int) AS spec_history
          FROM receiving_checks c
          JOIN lots l USING(receipt_id) WHERE l.sku=%s AND (c.receipt_id=%s OR c.result<>'pass')
          ORDER BY (c.receipt_id=%s) DESC,c.created_at DESC""",(r["sku"],r["receipt_id"],r["receipt_id"])).fetchall()
        lines=linked(db,r["receipt_id"])
        current=specs(lines)
        for case in cases:
            case["spec_changed"]=case["receipt_id"]==r["receipt_id"] and case["spec_versions"]!=current
        return {"lot":r,"purchases":lines,"cases":cases}


def normalized_png(encoded):
    if not encoded:return None
    # The UI re-encodes photos to a bounded PNG. Only keep the decoded raster's essential chunks.
    try:
        raw=base64.b64decode(encoded,validate=True); sig=b"\x89PNG\r\n\x1a\n"
        if not raw.startswith(sig):raise ValueError()
        p=len(sig);chunks=[];pixels=bytearray();limit=0
        while p+12<=len(raw):
            size=int.from_bytes(raw[p:p+4],"big");tag=raw[p+4:p+8];end=p+12+size
            val=raw[p+8:p+8+size]
            if end>len(raw) or zlib.crc32(tag+val)!=int.from_bytes(raw[end-4:end],"big"):raise ValueError()
            if tag==b'IHDR':
                if p!=8:raise ValueError()
                w,h,depth,color,c,f,i=struct.unpack(">IIBBBBB",val)
                if not (0<w<=1600 and 0<h<=1600 and depth==8 and color in (2,6) and c==f==i==0):raise ValueError()
                limit=(1+w*(3 if color==2 else 4))*h
            elif not limit:raise ValueError()
            elif tag==b'IDAT':pixels.extend(val)
            elif tag==b'IEND':
                if size or end!=len(raw):raise ValueError()
                d=zlib.decompressobj();decoded=d.decompress(bytes(pixels),limit+1)
                if len(decoded)!=limit or not d.eof or d.unused_data:raise ValueError()
                return sig+b''.join(chunks)+raw[p:end]
            elif tag[:1].isupper():raise ValueError()
            if tag in (b'IHDR',b'IDAT'):chunks.append(raw[p:end])
            p=end
    except (ValueError,struct.error,zlib.error,binascii.Error):
        pass
    raise HTTPException(422,"照片无效或过大。 / Invalid or oversized photo.")


@router.post("/checks")
def inspect(d: Inspection):
    if not d.observation.strip():raise HTTPException(422,"请记录核验结果。 / Record what you checked.")
    photo=normalized_png(d.photo)
    with domain.connect("inventory") as db:
        # Serialize the same operation. After waiting, READ COMMITTED sees the first transaction.
        db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",(str(d.id),))
        existing=db.execute("""SELECT receipt_id,result,checked,spec_versions,observation,cause,method,action,inspector,photo
          FROM receiving_checks WHERE id=%s""",(d.id,)).fetchone()
        if existing:
            payload=d.model_dump(exclude={"id","photo"})
            if all(existing[k]==value for k,value in payload.items()) and existing["photo"]==photo:
                return {"id":d.id}
            raise HTTPException(409,"核验编号已用于不同内容 / Inspection ID already used for different content.")
        row=db.execute("SELECT received_qty FROM lots WHERE receipt_id=%s",(d.receipt_id,)).fetchone()
        if not row:raise HTTPException(404,"Unknown receipt")
        lines=linked(db,d.receipt_id)
        if specs(lines)!=d.spec_versions:raise HTTPException(409,"关联采购规格已变更，请重新扫码。 / Specifications changed. Scan again.")
        if d.result=="pass" and (not lines or any(not r["spec_version"] for r in lines)
            or sum(r["linked_qty"] for r in lines)!=row["received_qty"] or set(d.checked)!=set(FIELDS)):
            raise HTTPException(422,"合格记录需覆盖全部实收数量、关联规格及检查项。 / Complete all receipt links, agreed specs and checks.")
        saved=db.execute("""INSERT INTO receiving_checks(id,receipt_id,result,checked,spec_versions,observation,cause,method,action,inspector,photo)
          VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
          (d.id,d.receipt_id,d.result,Jsonb(d.checked),Jsonb(d.spec_versions),d.observation,d.cause,d.method,d.action,d.inspector,photo)).fetchone()
        if not saved:raise HTTPException(409,"此记录已提交，请重读。 / This check was already recorded.")
        return {"id":d.id}


@router.get("/checks/{case_id}/photo")
def photo(case_id:UUID):
    with domain.connect("inventory") as db:
        r=db.execute("SELECT photo FROM receiving_checks WHERE id=%s",(case_id,)).fetchone()
        if not r or not r["photo"]:raise HTTPException(404,"No photo")
        return {"png":base64.b64encode(r["photo"]).decode("ascii")}
