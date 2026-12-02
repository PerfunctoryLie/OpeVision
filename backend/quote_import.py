"""Preview and atomically apply an HKD quote sheet for one registered supplier."""
import base64
import hashlib
import json
import re
import unicodedata
from datetime import date,datetime
from binascii import Error as Base64Error
from decimal import Decimal, InvalidOperation
from io import BytesIO
from zipfile import ZipFile

from fastapi import APIRouter, HTTPException
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field

from .domain import DatabaseText, connect
from . import quote_versions as versions

router = APIRouter(prefix="/api/quotes/import")
MAX_BYTES = 2 * 1024 * 1024
MAX_ROWS = 500
ALIASES = {
    "sku": {"sku", "product code", "product id", "产品编号", "商品编号"},
    "price": {"unit price (hkd)", "unit price", "price", "单价", "报价", "单价(hkd)", "港币单价"},
    "supplier": {"supplier", "supplier id", "supplier code", "vendor", "vendor id", "vendor code",
                 "供应商", "供应商编号", "供应商编码", "供应商代码"},
    "currency": {"currency", "currency code", "ccy", "币种", "币种代码", "货币", "货币代码"},
    "moq":{"moq","起订量","minimum order quantity"},
    "pack_size":{"pack size","每包装件数","装箱量","每箱件数"},
    "price_basis":{"price basis","计价单位","报价单位"},
    "freight":{"freight","运费","运费条款"},
    "freight_amount":{"freight amount","运费金额"},
    "effective_from":{"effective from","生效日期","开始日期"},
    "effective_to":{"effective to","截止日期","到期日期"},
    "tiers":{"tiers","阶梯报价","阶梯价"},
}


class Upload(BaseModel):
    supplier_id: DatabaseText = Field(min_length=1, max_length=40)
    file_b64: str = Field(min_length=1, max_length=4 * ((MAX_BYTES + 2) // 3))
    file_name: str = Field(default="quote.xlsx",max_length=200,pattern=r"^[^\x00\r\n/\\]+$")
    quantity: int = Field(default=1,strict=True,ge=1,le=1_000_000_000)


class Confirmation(Upload):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


def invalid(message, row=None):
    prefix = f"第 {row} 行 / Row {row} · " if row is not None else ""
    raise HTTPException(422, prefix + message)


def columns_for(header):
    columns = {}
    for idx, value in enumerate(header):
        normalized = unicodedata.normalize("NFKC", str(value or "")).casefold()
        key = " ".join(normalized.replace("_", " ").replace("-", " ").split())
        field = next((field for field, names in ALIASES.items() if key in names), None)
        if field:
            if field in columns:
                invalid("表头重复 / Duplicate column: " + field, 1)
            columns[field] = idx
        elif re.search(r"\b(?:currency|ccy|price|supplier|vendor)\b|币种|货币|单价|报价|供应商", key):
            invalid(f"无法确认列“{str(value)[:80]}”的含义。请按模板标明单价、币种和供应商编号，或移除无关列。"
                    " / Ambiguous quote column. Use template headers or remove unrelated columns.", 1)
    if not {"sku", "price"} <= columns.keys():
        invalid("首行需包含 SKU、单价 / First row needs SKU and Unit price (HKD).", 1)
    return columns


def quote_price(value, row):
    try:
        amount = Decimal(str(value).strip())
        if not amount.is_finite() or not Decimal(0) < amount < Decimal("10000000000"):
            raise ValueError()
        rounded = amount.quantize(Decimal(".01"))
        if rounded != amount:
            raise ValueError()
    except (InvalidOperation, ValueError):
        invalid("单价须为正数且最多两位小数 / Enter a positive unit price with up to two decimals.", row)
    return rounded


def identifier(cell, row):
    value = cell.value
    if value is None or isinstance(value, str):
        return (value or "").strip()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        # Excel can display 42 as 000042. These can be separate products or suppliers.
        fmt = cell.number_format or "General"
        if abs(value) < 10**15:
            if fmt.casefold() in ("general", "@"):
                return str(int(value)) if int(value) == value else str(value)
            if len(fmt) <= 120 and fmt.strip("0") == "" and int(value) == value:
                return ("-" if value < 0 else "") + str(abs(int(value))).zfill(len(fmt))
    invalid("请将编号按文本存储，以保留完整编号 / Store the identifier as text to preserve its exact code.", row)


def excel_term(key,value):
    if value is None or value=="":
        return None
    if key in ("moq","pack_size"):
        n=Decimal(str(value))
        if not n.is_finite() or n<1 or n>1_000_000_000 or n!=n.to_integral_value():
            raise ValueError()
        return int(n)
    if key in ("effective_from","effective_to"):
        if isinstance(value,datetime):
            return value.date().isoformat()
        return date.fromisoformat(str(value)).isoformat()
    if key=="tiers":
        tiers=[]
        for entry in re.split(r"[;；\n]+",str(value).strip()):
            if not entry.strip():continue
            qty,price=re.split(r"[:：]",entry)
            tiers.append({"min_qty":int(qty.strip()),"unit_price":price.strip()})
        return tiers
    if key=="freight_amount":
        return str(value)
    choices=({"含运费":"included","含":"included","另计":"extra","待确认":"unknown"} if key=="freight"
             else {"件":"unit","每件":"unit","包装":"pack","每箱":"pack","每包装":"pack"})
    norm=str(value).strip().casefold()
    return choices.get(norm,norm)


def sheet_rows(book, supplier,details=False):
    visible = [s for s in book.worksheets if s.sheet_state == "visible"]
    if len(visible) == 1:
        sheet = visible[0]
    else:
        named = [s for s in visible if s.title.strip().casefold() in ("报价", "quotes")]
        if len(named) != 1:
            invalid("有多个工作表时，请将报价页命名为 Quotes 或 报价 / Name the quote sheet Quotes or 报价.")
        sheet = named[0]
    # Some spreadsheet exporters store an inaccurate used range.
    sheet.reset_dimensions()
    header_rows = sheet.iter_rows(max_row=1)
    try:
        header = next(header_rows, None)
    finally:
        header_rows.close()
    if header is None:
        invalid("表格为空 / Empty worksheet.")
    columns = columns_for([c.value for c in header])
    result = []
    seen = {}
    rows = sheet.iter_rows(min_row=2, max_col=max(columns.values()) + 1)
    for rownum, cells in enumerate(rows, start=2):
        if rownum > 5001:
            invalid("请移除末尾空行，工作表超过 5000 行 / Trim unused rows; worksheet exceeds 5000 rows.")
        fields = {field: cells[col] for field, col in columns.items()}
        if all(c.value is None or c.value == "" for c in fields.values()):
            continue
        if len(result) >= MAX_ROWS:
            invalid("单次最多导入 500 行 / Import up to 500 quotes per file.", rownum)
        if any(c.data_type in ("f", "e") for c in fields.values()):
            invalid("请将公式转换为值，并修复错误值 / Replace formulas with values and resolve cell errors.", rownum)
        sku = identifier(fields["sku"], rownum)
        if not sku or len(sku) > 120:
            invalid("产品编号缺失或过长 / Product code missing or too long.", rownum)
        if sku in seen:
            invalid(f"SKU {sku} 与第 {seen[sku]} 行重复 / Duplicate of row {seen[sku]}.", rownum)
        if "supplier" in fields and identifier(fields["supplier"], rownum) != supplier:
            invalid("供应商编号与所选供应商不一致 / Supplier ID must match the selected supplier.", rownum)
        if "currency" in fields and str(fields["currency"].value or "").strip().upper() not in ("HKD", "港币", "港元"):
            invalid("币种需为 HKD / Currency must be HKD.", rownum)
        seen[sku] = rownum
        fmt=(fields["price"].number_format or "").upper()
        foreign=re.search(r"(?:USD|EUR|GBP|CNY|RMB|JPY|AUD|CAD|CHF|NZD|SGD|TWD|KRW|INR|[€£¥￥₩₹]|US\$|NT\$|CA\$|AU\$)",fmt)
        # A bare dollar sign is shared by several currencies. A currency column or HKD header resolves it.
        explicit_hkd=("currency" in fields or "HKD" in str(header[columns["price"]].value).upper()
                      or any(mark in fmt for mark in ("HKD","HK$","港元","港币")))
        ambiguous_dollar="$" in re.sub(r"\[\$-[^\]]*\]","",fmt) and not explicit_hkd
        if ambiguous_dollar and not foreign:
            invalid("请注明港币币种或使用 Unit price (HKD) 表头 / Confirm HKD in the currency column or price heading.",rownum)
        if foreign:
            invalid("价格格式含外币标识，请核对币种后以港币导入 / Foreign currency in price format. Verify and supply HKD.",rownum)
        price=quote_price(fields["price"].value, rownum)
        if not details:
            result.append((rownum,sku,price))
            continue
        metadata={}
        evidence={}
        for key,cell in fields.items():
            target={"price":"unit_price","supplier":"supplier_id"}.get(key,key)
            evidence[target]={"sheet":sheet.title,"cell":get_column_letter(columns[key]+1)+str(rownum),
                              "value":str(cell.value) if cell.value is not None else None}
            if key in versions.TERMS and key!="currency":
                try:
                    metadata[key]=excel_term(key,cell.value)
                except (ValueError,InvalidOperation,OverflowError):
                    invalid(f"{key} 值无效 / Invalid term in {evidence[target]['cell']}.",rownum)
        result.append((rownum,sku,price,metadata,evidence))
    if not result:
        invalid("表格中没有报价行 / No quote rows.")
    return result


def parse_sheet(upload,details=False):
    try:
        content = base64.b64decode(upload.file_b64, validate=True)
    except (Base64Error, ValueError):
        invalid("文件编码无效 / Invalid upload encoding.")
    if len(content) > MAX_BYTES:
        raise HTTPException(413, "文件须小于等于 2 MiB / File limit is 2 MiB.")
    try:
        stream = BytesIO(content)
        with ZipFile(stream) as archive:
            members = archive.infolist()
            if len(members) > 500 or sum(m.file_size for m in members) > 16 * 1024 * 1024:
                invalid("解压后的文件过大 / Expanded workbook too large.")
            if "xl/workbook.xml" not in archive.namelist() or "xl/vbaProject.bin" in archive.namelist():
                invalid("请选择 .xlsx 工作簿 / Choose an .xlsx workbook.")
        book = load_workbook(stream, read_only=True, data_only=False, keep_links=False)
        try:
            return sheet_rows(book, upload.supplier_id,details)
        finally:
            book.close()
    except HTTPException:
        raise
    except Exception as exc:
        # Malformed workbook parts can fail in either ZIP, XML or openpyxl parsers.
        raise HTTPException(422, "无法读取工作簿，请另存为 .xlsx / Save the workbook as .xlsx and try again.") from exc


def analyze_upload(db,upload,rows,source_hash):
    supplier=upload.supplier_id
    output=[]
    counts={"insert":0,"update":0,"unchanged":0}
    for rownum,sku,price,metadata,cells in rows:
        old_versions=versions.baseline(db,sku,supplier)
        current_date=metadata.get("effective_from") or versions.today().isoformat()
        old=versions.active_version(old_versions,current_date)
        live=versions.catalogue(db,sku,supplier)
        if (live and live["currency"]!="HKD") or (old and old["currency"]!="HKD"):
            invalid("已有报价币种与 HKD 不同 / Existing currency differs from HKD.",rownum)
        # The template applies only the supplied columns. Identify inherited values with their source.
        terms={k:old[k] for k in versions.TERMS} if old else {}
        terms.update(unit_price=price,currency="HKD",effective_from=metadata.get("effective_from"),
                     price_basis=metadata.get("price_basis") or (old["price_basis"] if old else "unit"))
        evidence={}
        for k in versions.TERMS:
            if old and k not in cells and k not in ("effective_from","currency","unit_price"):
                previous=old.get("evidence",{}).get(k,{})
                evidence[k]={**previous,"value":previous.get("value",old[k]),"inherited":True,
                             "source_name":previous.get("source_name",old["source_name"])}
                if old.get("source_url") and "source_url" not in evidence[k]:
                    evidence[k]["source_url"]=old["source_url"]
        for k,v in metadata.items():
            # Blank supplied cells explicitly remove a value. Freight has an enumerated blank.
            if k=="price_basis":
                continue
            terms[k]=v if v is not None else {"tiers":[],"freight":"unknown"}.get(k)
        if old and "tiers" not in cells and (old["price_basis"]!=terms["price_basis"] or
                (terms["price_basis"]=="pack" and old["pack_size"]!=terms.get("pack_size"))):
            terms["tiers"]=[]
            evidence["tiers"]={"value":[],"source_name":"包装或计价单位变化，阶梯待重新确认 / Reconfirm price breaks after unit change"}
        if old and terms.get("price_basis")=="unit" and old.get("price_basis")=="pack" and "pack_size" not in cells:
            terms["pack_size"]=None
            evidence["pack_size"]={"value":None,"source_name":"计价单位改为按件，包装件数已清除 / Pack size cleared after switching to per-unit pricing"}
        if terms.get("freight")!="extra":
            if metadata.get("freight_amount") is not None:
                invalid("仅另计运费时填金额 / Enter the amount only for extra freight.",rownum)
            terms["freight_amount"]=None
        try:
            normalized=versions.Terms(**terms).canonical()
        except ValueError as exc:
            invalid("报价条款无效 / Invalid quote terms: "+str(exc).splitlines()[1][:200],rownum)
        evidence.update({k:{**v,"source_name":upload.file_name} for k,v in cells.items()})
        if "effective_from" not in cells or metadata.get("effective_from") is None:
            evidence["effective_from"]={**evidence.get("effective_from",{}),"value":versions.today().isoformat(),
                                        "source_name":"按本次审核日期启用 / Applied on review date"}
        if "price_basis" not in cells and not old:
            evidence["price_basis"]={**cells["unit_price"],"value":terms["price_basis"],"source_name":upload.file_name}
        if "currency" not in evidence:
            evidence["currency"]={"value":"HKD","source_name":"HKD import"}
        if "supplier_id" not in evidence:
            evidence["supplier_id"]={"value":supplier,"source_name":"Import supplier selection"}
        review=versions.proposal(db,sku,supplier,normalized,evidence,"excel",upload.file_name,upload.quantity,source_hash)
        previous=review["previous"]
        latest=old_versions[0] if old_versions else None
        # Omission of an effective date means from the day accepted. Reopening the same file is idempotent.
        same_document=bool(latest and latest.get("id") and db.execute(
            "SELECT 1 FROM quote_versions WHERE id=%s AND source_hash=%s",(latest["id"],source_hash)).fetchone())
        status="insert" if not previous else "update" if review["changes"] else "unchanged"
        if same_document:
            status="unchanged"
            review.update(versions.comparison(latest,latest,upload.quantity))
        counts[status]+=1
        output.append({"row":rownum,"sku":sku,"price":format(price,".2f"),
                       "previous":previous["unit_price"] if previous else None,"status":status,
                       "needs_version":not same_document,"review":review,
                       "catalogue_price":live["unit_price"] if live else None})
    token=versions.fingerprint([source_hash,upload.file_name,supplier,
                                [(r["review"]["token"],r["catalogue_price"]) for r in output]])
    return {"rows":output,"counts":counts,"token":token,"requires_confirmation":any(r["needs_version"] for r in output)}


@router.post("/preview")
def preview(upload: Upload):
    rows=parse_sheet(upload,details=True)
    source_hash=hashlib.sha256(base64.b64decode(upload.file_b64)).hexdigest()
    with connect("supply") as db:
        return analyze_upload(db,upload,rows,source_hash)


@router.post("/commit")
def commit(upload: Confirmation):
    rows=parse_sheet(upload,details=True)
    contents=base64.b64decode(upload.file_b64)
    source_hash=hashlib.sha256(contents).hexdigest()
    with connect("supply") as db:
        db.execute("LOCK TABLE quotes IN SHARE ROW EXCLUSIVE MODE")
        report=analyze_upload(db,upload,rows,source_hash)
        if not report["requires_confirmation"]:
            return report
        if upload.token!=report["token"]:
            raise HTTPException(409,"报价或原件已变化，请重新预览 / Quotes or workbook changed. Preview again.")
        db.execute("INSERT INTO quote_sources VALUES (%s,%s) ON CONFLICT DO NOTHING",(source_hash,contents))
        for row in report["rows"]:
            if row["needs_version"]:
                review=row["review"]
                review["proposed"]=versions.accept(db,review,review["token"],source_hash)
        return report
