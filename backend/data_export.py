"""Download the selected desks' business records, including empty tables."""
import csv
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from io import BytesIO, TextIOWrapper
from typing import Annotated, Literal
from unicodedata import east_asian_width
from uuid import UUID
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException, Query, Response
from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from . import domain

router = APIRouter(prefix="/api")
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@dataclass(frozen=True)
class Table:
    key: str
    zh: str
    en: str
    fields: str
    order: str = ""  # A derived sheet has no source table to query.

    @property
    def columns(self):
        return self.fields.split()


SUPPLY = (
    Table("quote_versions", "供应商库-报价版本审核", "Supply - Quote revisions",
          "id sku supplier_id revision snapshot evidence observed_on effective_from effective_to source_type source_name source_hash created_at", "sku,supplier_id,revision"),
    Table("products", "供应商库-商品", "Supply - Products", "sku name unit", "sku"),
    Table("locations", "供应商库-地点", "Supply - Locations", "id name kind lon lat", "id"),
    Table("quotes", "供应商库-报价", "Supply - Quotes", "supplier_id sku unit_price currency", "supplier_id,sku"),
    Table("quote_tiers", "供应商库-阶梯报价", "Supply - Quantity breaks", "sku supplier_id min_qty unit_price", "sku,supplier_id,min_qty"),
    Table("material_costs", "供应商库-材料成本", "Supply - Material costs", "sku material kg_per_unit price_per_kg other_per_unit currency as_of source", "sku"),
    Table("supplier_observation_sets", "供应商库-质量交付观察", "Supply - Observations", "sku supplier_id currency observations revision", "sku,supplier_id"),
)
INVENTORY = (
    Table("purchase_lines", "仓储库-采购行", "Inventory - Purchase lines",
          "id po_number line_number sku supplier_id warehouse_id expected_date qty unit_price currency created_at", "supplier_id,po_number,line_number"),
    Table("purchase_amendments", "仓储库-采购行修订", "Inventory - PO revisions",
          "purchase_id version expected_date unit_price currency created_at", "purchase_id,version"),
    Table("delivery_impact_events", "仓储库-交期变更审核", "Inventory - Delivery reviews",
          "request_id purchase_id version report created_at", "purchase_id,version"),
    Table("po_receipts", "仓储库-采购收货关联", "Inventory - PO receipt links",
          "id purchase_id receipt_id qty created_at", "purchase_id,created_at,id"),
    Table("invoice_lines", "仓储库-发票行", "Inventory - Invoice lines",
          "id purchase_id supplier_id invoice_number line_number qty unit_price currency created_at", "supplier_id,invoice_number,line_number"),
    Table("lot_costs", "仓储库-批次成本", "Inventory - Lot costs",
          "receipt_id unit_price currency version", "receipt_id"),
    Table("rfq_records", "仓储库-询价需求", "Inventory - RFQs",
          "id sku version description fields updated_at", "sku,updated_at,id"),
    Table("po_spec_records", "仓储库-采购约定规格", "Inventory - PO specifications",
          "purchase_id version rfq_id rfq_version fields description created_at", "purchase_id,version"),
    Table("receiving_checks", "仓储库-收货检查", "Inventory - Receiving checks",
          "id receipt_id result checked spec_versions observation cause method action inspector created_at", "receipt_id,created_at,id"),
    Table("stock_counts", "仓储库-盘点", "Inventory - Counts", "request_id receipt_id previous_qty counted_qty note created_at", "created_at,request_id"),
    Table("lots", "仓储库-收货批次", "Inventory - Receipt lots",
          "receipt_id lot_id request_id sku supplier_id warehouse_id received_qty remaining_qty created_at",
          "created_at,receipt_id"),
    Table("shipments", "仓储库-出库记录", "Inventory - Shipments",
          "order_id revision sku warehouse_id destination_id target_qty created_at", "order_id,revision"),
    Table("lot_movements", "仓储库-批次流水", "Inventory - Lot movements",
          "order_id revision receipt_id shipped_delta", "order_id,revision,receipt_id"),
    Table("balances", "仓储库-各仓库存余额", "Inventory - Warehouse balances", "sku warehouse_id qty"),
    Table("allocations", "仓储库-实际出库分摊", "Inventory - Order allocations",
          "order_id lot_id receipt_id sku supplier_id warehouse_id destination_id qty"),
)
SALES = (
    Table("sale_prices", "销售库-实际售价", "Sales - Sale prices",
          "order_id unit_price currency version", "order_id"),
    Table("orders", "销售库-销售单", "Sales - Orders",
          "id request_id sku warehouse_id destination_id qty initial_qty revision status reason correction_note created_at picks",
          "created_at,id"),
    Table("order_events", "销售库-订单版本", "Sales - Order events",
          "order_id revision qty note posted last_attempt created_at override_picks pick_version", "order_id,revision"),
    Table("corrections", "销售库-订单更正", "Sales - Corrections",
          "request_id order_id base_revision qty note", "order_id,base_revision,request_id"),
)
Source = Literal["supply", "inventory", "sales"]
SOURCE_TABLES = {"supply": SUPPLY, "inventory": INVENTORY, "sales": SALES}
TABLES = SUPPLY + INVENTORY + SALES
LABELS = {
    "snapshot": "报价条款（JSON）",
    "evidence": "报价依据（JSON）",
    "observed_on": "记录日",
    "effective_from": "生效日期",
    "effective_to": "截止日期",
    "source_type": "来源类型",
    "source_name": "原件名称",
    "source_hash": "原件 SHA-256",
    "po_number": "采购单号",
    "line_number": "行号",
    "expected_date": "预计到货日期",
    "purchase_id": "采购行编号",
    "version": "记录版本",
    "report": "影响报告（JSON）",
    "invoice_number": "发票号",
    "description": "说明原文",
    "fields": "规格要求（JSON）",
    "updated_at": "更新时间（UTC）",
    "rfq_id": "询价编号",
    "rfq_version": "询价版本",
    "result": "检查结果",
    "checked": "已核对项目（JSON）",
    "spec_versions": "约定规格版本（JSON）",
    "observation": "检查现象",
    "cause": "原因",
    "method": "辨别方法",
    "action": "处置",
    "inspector": "核验人",
    "min_qty":"起订件数","material":"材料","kg_per_unit":"每件用量(kg)","price_per_kg":"每kg价格",
    "other_per_unit":"其他材料成本","as_of":"行情日期","source":"行情来源","observations":"观测记录(JSON)",
    "previous_qty":"盘点前数量","counted_qty":"实盘数量",
    "sku": "SKU", "name": "名称", "unit": "单位", "id": "编号", "kind": "地点类型",
    "lon": "经度", "lat": "纬度", "supplier_id": "供应商编号", "unit_price": "单价", "currency": "币种",
    "receipt_id": "收货单号", "lot_id": "批次编号", "request_id": "请求编号", "warehouse_id": "仓库编号",
    "received_qty": "收货数量", "remaining_qty": "剩余数量", "created_at": "创建时间（UTC）",
    "order_id": "销售单号", "revision": "版本", "destination_id": "收货方编号", "target_qty": "目标出库数量",
    "shipped_delta": "出库增减量", "qty": "数量", "initial_qty": "初始数量", "status": "状态", "reason": "待出库原因",
    "correction_note": "更正说明", "picks": "指定批次（JSON）", "note": "说明", "posted": "已过账",
    "override_picks": "重选批次（JSON）", "pick_version": "拣货方案版本",
    "last_attempt": "上次处理时间（UTC）", "base_revision": "更正前版本",
}


def read_tables(db, tables):
    rows = {}
    for table in tables:
        if table.order:
            # Table names, fields and sort expressions come only from the definitions above.
            query = f"SELECT {','.join(table.columns)} FROM {table.key} ORDER BY {table.order}"
            rows[table.key] = db.execute(query).fetchall()
    return rows


def export_rows(sources=tuple(SOURCE_TABLES)):
    rows = {}
    with domain.business_snapshot(sources, inventory_catalog=True) as (supply, sales, inventory):
        if "supply" in sources:
            supply.execute("LOCK TABLE quote_tiers,material_costs,supplier_observation_sets,quote_versions IN SHARE MODE")
            rows.update(read_tables(supply, SUPPLY))
        if "sales" in sources:
            sales.execute("LOCK TABLE sale_prices IN SHARE MODE")
            rows.update(read_tables(sales, SALES))
        if "inventory" in sources:
            rows.update(read_tables(inventory, INVENTORY))
            rows["allocations"] = domain.read_allocations(inventory)
            # Include zero balances for every registered SKU/warehouse, even on an inventory-only export.
            products = rows.get("products")
            if products is None:
                products = supply.execute("SELECT sku FROM products ORDER BY sku").fetchall()
            warehouses = supply.execute("""SELECT id,kind FROM locations l WHERE kind='warehouse'
                AND NOT EXISTS (SELECT 1 FROM pending_location_keys k WHERE k.location_id=l.id)
                ORDER BY id""").fetchall()
            rows["balances"] = domain.warehouse_balances(products, warehouses, rows["lots"])
    return rows


def export_value(value):
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat()
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return value


def csv_value(value):
    value = export_value(value)
    # Spreadsheet apps may execute formula-looking text when opening a CSV.
    if isinstance(value, str) and (value.startswith(("\t", "\r", "\n")) or
                                   value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠"))):
        return "'" + value
    return value


def sheet_info(table, lang):
    if lang == "zh":
        return table.zh, [LABELS[field] for field in table.columns]
    return table.en, table.columns


def csv_archive(output, rows, lang, tables=TABLES):
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for table in tables:
            title, headers = sheet_info(table, lang)
            fields = table.columns
            with archive.open(title + ".csv", "w") as entry:
                with TextIOWrapper(entry, encoding="utf-8-sig", newline="") as stream:
                    writer = csv.writer(stream)
                    writer.writerow(headers)
                    for row in rows[table.key]:
                        writer.writerow(csv_value(row[field]) for field in fields)


def display_width(value):
    return sum(2 if east_asian_width(ch) in ("W", "F") else 1 for ch in str(value or "")[:60])


def excel_workbook(output, rows, lang, tables=TABLES):
    book = Workbook()
    book.remove(book.active)
    continuation = None
    header_fill = PatternFill("solid", fgColor="205B54")
    header_font = Font(bold=True, color="FFFFFF")
    for table in tables:
        title, headers = sheet_info(table, lang)
        fields = table.columns
        if len(rows[table.key]) > 1048575:
            raise HTTPException(422, "记录数超出 Excel 工作表上限，请选择 CSV / Too many rows for Excel. Select CSV.")
        sheet = book.create_sheet(title)
        sheet.append(headers)
        for cell in sheet[1]:
            cell.fill = header_fill
            cell.font = header_font
        widths = [display_width(label) for label in headers]
        for index, row in enumerate(rows[table.key], 2):
            for column, field in enumerate(fields, 1):
                value = export_value(row[field])
                cell = sheet.cell(index, column)
                if isinstance(value, str):
                    if (ILLEGAL_CHARACTERS_RE.search(value)
                            or "\ufffe" in value or "\uffff" in value):
                        raise HTTPException(422, "此字段超过 Excel 的文本限制，请选择 CSV / Text cannot fit an Excel cell. Select CSV.")
                    if len(value.encode("utf-16-le")) > 65534:
                        if continuation is None:
                            continuation=book.create_sheet("长文本" if lang=="zh" else "Long text")
                            continuation.append(["工作表","行","字段","分段","内容"] if lang=="zh"
                                                else ["Sheet","Row","Field","Part","Text"])
                        first=continuation.max_row+1
                        for part,start in enumerate(range(0,len(value),16000),1):
                            continuation.append([title,index,field,part,value[start:start+16000]])
                            continuation.cell(continuation.max_row,5).data_type="s"
                        value=f"{continuation.title} · {first}–{continuation.max_row}"
                    # Keep exact identifiers/text even if they start with '=' or look like Excel errors.
                    cell.value = value
                    cell.data_type = "s"
                else:
                    cell.value = value
                if field == "unit_price":
                    cell.number_format = "#,##0.00##"
                widths[column - 1] = max(widths[column - 1], display_width(value))
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = sheet.dimensions
        for i, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(i)].width = min(60, max(12, width + 3))
    book.save(output)
    book.close()


@router.get("/export", response_class=Response, responses={200: {"content": {XLSX_TYPE: {}, "application/zip": {}}}})
def download(format: Literal["xlsx", "csv"] = "xlsx", lang: Literal["zh", "en"] = "zh",
             sources: Annotated[list[Source] | None, Query(min_length=1)] = None):
    # Iterate in workbook order regardless of the order or repetition of query parameters.
    selected = tuple(key for key in SOURCE_TABLES if sources is None or key in sources)
    tables = tuple(table for key in selected for table in SOURCE_TABLES[key])
    rows = export_rows(selected)
    output = BytesIO()
    if format == "xlsx":
        excel_workbook(output, rows, lang, tables)
        extension, media_type = "xlsx", XLSX_TYPE
    else:
        csv_archive(output, rows, lang, tables)
        extension, media_type = "zip", "application/zip"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    filename = f"OpeVision-{stamp}.{extension}"
    return Response(output.getvalue(), media_type=media_type,
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})
