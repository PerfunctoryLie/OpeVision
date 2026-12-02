"""Three-database traceability. All quantities use the product's base unit."""

import logging
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from typing import Annotated, Callable
from uuid import NAMESPACE_URL, UUID, uuid5

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, StrictInt, model_validator

from . import schema

router = APIRouter(prefix="/api")
log = logging.getLogger(__name__)
_dsn_for: Callable[[str], str] | None = None

# PostgreSQL text columns reject NUL bytes. Reject them at the HTTP boundary.
DatabaseText = Annotated[str, Field(pattern=r"^[^\x00]*$")]


class Receipt(BaseModel):
    request_id: UUID
    sku: DatabaseText
    supplier_id: DatabaseText
    warehouse_id: DatabaseText
    qty: StrictInt = Field(gt=0, le=1_000_000)


class Pick(BaseModel):
    lot_id: DatabaseText = Field(min_length=1, max_length=120)
    qty: StrictInt = Field(gt=0, le=1_000_000)


class Order(BaseModel):
    request_id: UUID
    sku: DatabaseText
    warehouse_id: DatabaseText
    destination_id: DatabaseText
    qty: StrictInt = Field(gt=0, le=1_000_000)
    picks: list[Pick] = Field(default_factory=list, max_length=200)


class Correction(BaseModel):
    request_id: UUID
    qty: StrictInt = Field(gt=0, le=1_000_000)
    revision: StrictInt = Field(gt=0, le=2_147_483_647)
    reason: DatabaseText = Field(min_length=1,max_length=240)


class PickChange(BaseModel):
    pick_version: StrictInt = Field(ge=0)
    picks: list[Pick] = Field(max_length=200)


class Location(BaseModel):
    id: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$", max_length=40)
    name: DatabaseText = Field(min_length=1, max_length=100)
    kind: str = Field(pattern=r"^(supplier|warehouse|customer|distribution)$")
    lon: float | None = Field(default=None, ge=-180, le=180, strict=True, allow_inf_nan=False)
    lat: float | None = Field(default=None, ge=-90, le=90, strict=True, allow_inf_nan=False)

    @model_validator(mode="after")
    def check_input(self):
        self.name = self.name.strip()
        if not self.name:
            raise ValueError("Enter a location name.")
        if (self.lon is None) != (self.lat is None):
            raise ValueError("Supply both longitude and latitude, or leave both empty.")
        return self


def connect(db):
    if _dsn_for is None:
        raise RuntimeError("Database configuration has not been initialized")
    return psycopg.connect(_dsn_for(db), row_factory=dict_row, connect_timeout=3)


def _seed_key(label):
    return uuid5(NAMESPACE_URL, "urn:supplydesk:pilot-sample:v1:" + label)

# --- Demo / synthetic seed data (Phase 3) ---
# All rows below are synthetic demo data. They are identified by the
# deterministic _seed_key request ids and by the SEED_* id sets, so the
# one-click reset and the demo-data flag can tell them apart from data
# the user entered. Purchase prices are roughly 1/3 of the assumed
# retail price (see the per-line retail comments in SEED_QUOTES).
SEED_SUPPLIERS = [
    ("SUP-03", "葵涌 · 明辉阀门", "supplier", 114.125, 22.363),
    ("SUP-04", "屯门 · 华联阀门五金", "supplier", 113.966, 22.391),
    ("SUP-05", "观塘 · 东泰工业", "supplier", 114.226, 22.310),
    ("SUP-06", "青衣 · 南星化工", "supplier", 114.108, 22.355),
    ("SUP-07", "元朗 · 伟成化学", "supplier", 114.026, 22.444),
    ("SUP-08", "粉岭 · 联和实业", "supplier", 114.139, 22.492),
    ("SUP-09", "葵涌 · 港机设备", "supplier", 114.133, 22.360),
    ("SUP-10", "屯门 · 海港机械", "supplier", 113.979, 22.375),
    ("SUP-11", "将军澳 · 东南重工", "supplier", 114.266, 22.315),
    ("SUP-12", "上水 · 祥兴装备", "supplier", 114.128, 22.503),
    ("SUP-13", "沙田 · 宜居小家具", "supplier", 114.198, 22.379),
    ("SUP-14", "观塘 · 新艺家具", "supplier", 114.225, 22.315),
    ("SUP-15", "荃湾 · 宏基木业", "supplier", 114.119, 22.370),
    ("SUP-16", "新蒲岗 · 美瓷餐具", "supplier", 114.198, 22.337),
    ("SUP-17", "九龙湾 · 祥和餐具", "supplier", 114.211, 22.324),
    ("SUP-18", "葵涌 · 佳储物运", "supplier", 114.126, 22.367),
    ("SUP-19", "元朗 · 合益收纳", "supplier", 114.035, 22.434),
    ("SUP-20", "观塘 · 厨乐用品", "supplier", 114.229, 22.311),
    ("SUP-21", "屯门 · 家品厨具", "supplier", 113.973, 22.389),
    ("SUP-22", "红磡 · 光辉灯饰", "supplier", 114.187, 22.304),
    ("SUP-23", "深水埗 · 永盛地毯", "supplier", 114.162, 22.331),
    ("SUP-24", "黄竹坑 · 柔美家纺", "supplier", 114.169, 22.249),
    ("SUP-25", "大埔 · 合兴包装", "supplier", 114.165, 22.452),
    ("SUP-26", "葵涌 · 坚成螺丝", "supplier", 114.130, 22.362),
    ("SUP-27", "荃湾 · 联泰纺织", "supplier", 114.118, 22.373),
    ("SUP-28", "观塘 · 迅联电子", "supplier", 114.227, 22.310),
]

SEED_PRODUCTS = [
    ("SKU-001", "保温杯 500 ml", "件"),
    ("VLV-001", "不锈钢球阀 DN50", "件"),
    ("VLV-002", "黄铜闸阀 DN40", "件"),
    ("VLV-003", "蝶阀 DN80", "件"),
    ("VLV-004", "气动法兰球阀 DN65", "件"),
    ("CHM-001", "工业清洗剂 20L", "箱"),
    ("CHM-002", "环氧树脂 AB胶 5kg", "箱"),
    ("CHM-003", "润滑剂 500ml", "箱"),
    ("MCH-001", "手动液压叉车 2T", "套"),
    ("MCH-002", "码头用尼龙吊带 5T", "套"),
    ("MCH-003", "小型电动绞盘 12V", "套"),
    ("MCH-004", "港口防撞胶条 1m", "件"),
    ("MCH-005", "港口移动登车桥 2T", "套"),
    ("FUR-001", "折叠办公桌 120cm", "件"),
    ("FUR-002", "三层置物架 60cm", "件"),
    ("FUR-003", "实木小边几 45cm", "件"),
    ("TBL-001", "陶瓷马克杯 350ml", "件"),
    ("TBL-002", "密胺餐盘 10寸", "件"),
    ("TBL-003", "不锈钢餐碗 12cm", "件"),
    ("STO-001", "PP 收纳箱 60L", "件"),
    ("STO-002", "折叠布衣柜 120cm", "件"),
    ("KIT-001", "不锈钢汤锅 24cm", "件"),
    ("KIT-002", "硅胶锅铲套装 5件", "套"),
    ("LGT-001", "LED 工矿灯 100W", "件"),
    ("CRP-001", "办公室方块地毯 50x50cm", "箱"),
    ("CSH-001", "记忆棉坐垫 40x40cm", "件"),
    ("PKG-001", "五层瓦楞纸箱 60x40x40cm", "件"),
    ("PKG-002", "缠绕膜 50cm x 300m", "件"),
    ("FST-001", "不锈钢螺栓 M8x30", "箱"),
    ("TEX-001", "阻燃帆布 1.5m", "件"),
    ("ELC-001", "USB-C 充电器 65W", "件"),
]

SEED_QUOTES = [
    ("SUP-01", "SKU-001", 32.4, "HKD"),  # retail ~HKD 98
    ("SUP-02", "SKU-001", 30.8, "HKD"),  # retail ~HKD 98
    ("SUP-03", "VLV-001", 285.0, "HKD"),  # retail ~HKD 850
    ("SUP-04", "VLV-002", 168.0, "HKD"),  # retail ~HKD 500
    ("SUP-05", "VLV-003", 320.0, "HKD"),  # retail ~HKD 950
    ("SUP-05", "VLV-004", 395.0, "HKD"),  # retail ~HKD 1180
    ("SUP-06", "CHM-001", 165.0, "HKD"),  # retail ~HKD 500
    ("SUP-06", "CHM-002", 205.0, "HKD"),  # retail ~HKD 620
    ("SUP-07", "CHM-002", 215.0, "HKD"),  # retail ~HKD 645
    ("SUP-07", "CHM-001", 170.0, "HKD"),  # retail ~HKD 510
    ("SUP-08", "CHM-003", 25.0, "HKD"),  # retail ~HKD 75
    ("SUP-08", "CHM-001", 180.0, "HKD"),  # retail ~HKD 540
    ("SUP-09", "MCH-001", 2450.0, "HKD"),  # retail ~HKD 7350
    ("SUP-10", "MCH-002", 380.0, "HKD"),  # retail ~HKD 1140
    ("SUP-11", "MCH-003", 950.0, "HKD"),  # retail ~HKD 2850
    ("SUP-12", "MCH-004", 120.0, "HKD"),  # retail ~HKD 360
    ("SUP-12", "MCH-005", 2800.0, "HKD"),  # retail ~HKD 8400
    ("SUP-13", "FUR-001", 390.0, "HKD"),  # retail ~HKD 1180
    ("SUP-14", "FUR-002", 210.0, "HKD"),  # retail ~HKD 630
    ("SUP-15", "FUR-003", 260.0, "HKD"),  # retail ~HKD 780
    ("SUP-16", "TBL-001", 18.5, "HKD"),  # retail ~HKD 55
    ("SUP-17", "TBL-002", 22.0, "HKD"),  # retail ~HKD 66
    ("SUP-17", "TBL-003", 16.0, "HKD"),  # retail ~HKD 48
    ("SUP-18", "STO-001", 42.0, "HKD"),  # retail ~HKD 126
    ("SUP-19", "STO-002", 85.0, "HKD"),  # retail ~HKD 255
    ("SUP-20", "KIT-001", 75.0, "HKD"),  # retail ~HKD 225
    ("SUP-21", "KIT-002", 38.0, "HKD"),  # retail ~HKD 114
    ("SUP-22", "LGT-001", 95.0, "HKD"),  # retail ~HKD 285
    ("SUP-23", "CRP-001", 55.0, "HKD"),  # retail ~HKD 165
    ("SUP-24", "CSH-001", 28.0, "HKD"),  # retail ~HKD 84
    ("SUP-25", "PKG-001", 12.0, "HKD"),  # retail ~HKD 36
    ("SUP-25", "PKG-002", 18.0, "HKD"),  # retail ~HKD 54
    ("SUP-26", "FST-001", 45.0, "HKD"),  # retail ~HKD 135
    ("SUP-27", "TEX-001", 32.0, "HKD"),  # retail ~HKD 96
    ("SUP-28", "ELC-001", 65.0, "HKD"),  # retail ~HKD 199
]

SEED_PURCHASES = [
    ("PO-001", 1, "SUP-03", "VLV-001", "WH-01", -14, 40, 285.0),
    ("PO-002", 1, "SUP-04", "VLV-002", "WH-02", -7, 60, 168.0),
    ("PO-003", 1, "SUP-16", "TBL-001", "WH-01", -3, 200, 18.5),
    ("PO-004", 1, "SUP-25", "PKG-001", "WH-01", -1, 300, 12.0),
    ("PO-005", 1, "SUP-01", "SKU-001", "WH-01", 0, 120, 32.4),
    ("PO-006", 1, "SUP-02", "SKU-001", "WH-02", 1, 80, 30.8),
    ("PO-007", 1, "SUP-09", "MCH-001", "WH-01", 2, 20, 2450.0),
    ("PO-008", 1, "SUP-06", "CHM-001", "WH-02", 4, 50, 165.0),
    ("PO-009", 1, "SUP-17", "TBL-002", "WH-01", 5, 150, 22.0),
    ("PO-010", 1, "SUP-18", "STO-001", "WH-02", 7, 110, 42.0),
    ("PO-011", 1, "SUP-05", "VLV-003", "WH-01", 10, 30, 320.0),
    ("PO-012", 1, "SUP-12", "MCH-004", "WH-02", 14, 70, 120.0),
    ("PO-013", 1, "SUP-14", "FUR-002", "WH-01", 18, 45, 210.0),
    ("PO-014", 1, "SUP-22", "LGT-001", "WH-02", 21, 90, 95.0),
    ("PO-015", 1, "SUP-10", "MCH-002", "WH-01", 25, 40, 380.0),
    ("PO-016", 1, "SUP-23", "CRP-001", "WH-02", 28, 160, 55.0),
    ("PO-017", 1, "SUP-26", "FST-001", "WH-01", 30, 220, 45.0),
    ("PO-018", 1, "SUP-28", "ELC-001", "WH-02", 35, 100, 65.0),
    ("PO-019", 1, "SUP-20", "KIT-001", "WH-01", 38, 130, 75.0),
    ("PO-020", 1, "SUP-27", "TEX-001", "WH-02", 42, 180, 32.0),
]

SEED_RECEIPTS = [
    ("SUP-01", "WH-01", "SKU-001", 15),
    ("SUP-02", "WH-01", "SKU-001", 110),
    ("SUP-01", "WH-02", "SKU-001", 40),
    ("SUP-03", "WH-01", "VLV-001", 30),
    ("SUP-04", "WH-02", "VLV-002", 50),
    ("SUP-05", "WH-01", "VLV-003", 25),
    ("SUP-06", "WH-02", "CHM-001", 60),
    ("SUP-07", "WH-01", "CHM-002", 45),
    ("SUP-08", "WH-02", "CHM-003", 120),
    ("SUP-09", "WH-01", "MCH-001", 10),
    ("SUP-10", "WH-02", "MCH-002", 35),
    ("SUP-11", "WH-01", "MCH-003", 20),
    ("SUP-12", "WH-02", "MCH-004", 80),
    ("SUP-13", "WH-01", "FUR-001", 25),
    ("SUP-14", "WH-02", "FUR-002", 40),
    ('SUP-06', 'WH-01', 'CHM-001', 50),
    ('SUP-23', 'WH-01', 'CRP-001', 75),
    ('SUP-24', 'WH-01', 'CSH-001', 125),
    ('SUP-14', 'WH-01', 'FUR-002', 45),
    ('SUP-15', 'WH-01', 'FUR-003', 40),
    ('SUP-21', 'WH-01', 'KIT-002', 106),
    ('SUP-22', 'WH-01', 'LGT-001', 56),
    ('SUP-10', 'WH-01', 'MCH-002', 30),
    ('SUP-12', 'WH-01', 'MCH-005', 18),
    ('SUP-18', 'WH-01', 'STO-001', 62),
    ('SUP-16', 'WH-01', 'TBL-001', 100),
    ('SUP-27', 'WH-01', 'TEX-001', 112),
    ('SUP-06', 'WH-02', 'CHM-002', 45),
    ('SUP-28', 'WH-02', 'ELC-001', 87),
    ('SUP-26', 'WH-02', 'FST-001', 68),
    ('SUP-13', 'WH-02', 'FUR-001', 30),
    ('SUP-20', 'WH-02', 'KIT-001', 93),
    ('SUP-11', 'WH-02', 'MCH-003', 35),
    ('SUP-25', 'WH-02', 'PKG-001', 150),
    ('SUP-25', 'WH-02', 'PKG-002', 162),
    ('SUP-19', 'WH-02', 'STO-002', 81),
    ('SUP-17', 'WH-02', 'TBL-002', 87),
]

SEED_ORDERS = [
    (0, "WH-01", "C-01", "SKU-001", 20),
    (0, "WH-01", "DC-01", "SKU-001", 5),
    (0, "WH-02", "DC-01", "SKU-001", 8),
    (7, "WH-01", "C-01", "VLV-001", 25),
    (10, "WH-02", "DC-01", "VLV-002", 30),
    (13, "WH-01", "C-01", "CHM-001", 40),
    (14, "WH-02", "DC-01", "CHM-002", 35),
    (17, "WH-01", "C-01", "TBL-001", 80),
    (20, "WH-02", "DC-01", "MCH-004", 15),
    (21, "WH-01", "DC-01", "STO-001", 50),
    (24, "WH-02", "C-01", "FUR-001", 20),
    (27, "WH-01", "DC-01", "LGT-001", 45),
    (28, "WH-02", "C-01", "PKG-001", 120),
    (33, "WH-01", "DC-01", "CRP-001", 60),
    (35, "WH-02", "DC-01", "ELC-001", 70),
    (40, "WH-01", "C-01", "TEX-001", 90),
    (42, "WH-02", "DC-01", "FST-001", 55),
    (45, "WH-01", "C-01", "MCH-002", 20),
    (48, "WH-02", "DC-01", "STO-002", 65),
    (50, "WH-01", "C-01", "FUR-002", 35),
    (54, "WH-02", "DC-01", "KIT-001", 75),
    (57, "WH-01", "DC-01", "CSH-001", 100),
    (61, "WH-02", "C-01", "PKG-002", 130),
    (63, "WH-01", "DC-01", "VLV-003", 18),
    (66, "WH-02", "C-01", "CHM-003", 90),
    (69, "WH-01", "DC-01", "MCH-005", 8),
    (71, "WH-02", "C-01", "TBL-002", 70),
    (75, "WH-01", "DC-01", "FUR-003", 30),
    (78, "WH-02", "DC-01", "MCH-003", 25),
    (84, "WH-01", "C-01", "KIT-002", 85),
]

SEED_SUPPLIER_IDS = frozenset(
    ["SUP-01", "SUP-02"] + [row[0] for row in SEED_SUPPLIERS])
SEED_SKU_IDS = frozenset(row[0] for row in SEED_PRODUCTS)


def seed_request_ids():
    """All deterministic request UUIDs used by the demo seed."""
    ids = set()
    for index in range(len(SEED_RECEIPTS)):
        ids.add(_seed_key("receipt-" + str(index)))
    for index in range(len(SEED_ORDERS)):
        ids.add(_seed_key("order-" + str(index)))
    for index in range(len(SEED_PURCHASES)):
        ids.add(_seed_key("po-" + str(index)))
    for index in range(len(SEED_PURCHASES)):
        ids.add(_seed_key("po-receipt-" + str(index)))
    return ids


def _seed_catalog():
    """Insert the demo catalogue (products, locations, quotes).

    Idempotent: ON CONFLICT DO NOTHING everywhere, and a quote is only
    inserted while it has no version, so a price the user edited is never
    overwritten on restart. The reset endpoint deletes the seed quotes
    and their versions first, so calling this afterwards restores the
    seed prices.
    """
    from . import price_analysis, quote_versions
    with connect("supply") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")
        db.execute(schema.SUPPLY)
        db.execute(price_analysis.SCHEMA)
        db.execute(quote_versions.SCHEMA)
        with db.cursor() as cur:
            cur.executemany("INSERT INTO products VALUES (%s,%s,%s) ON CONFLICT DO NOTHING",
                            SEED_PRODUCTS)
            cur.executemany("INSERT INTO locations VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
                            schema.LOCATIONS + SEED_SUPPLIERS)
            cur.execute("""INSERT INTO sample_migrations VALUES ('spread-hk-sample-pins')
                           ON CONFLICT DO NOTHING RETURNING name""")
            if cur.fetchone():
                cur.executemany("""UPDATE locations SET lon=%s, lat=%s
                                WHERE id=%s AND name=%s AND kind=%s AND lon=%s AND lat=%s""",
                                [(lon, lat, site, name, kind, *schema.ORIGINAL_SAMPLE_COORDINATES[site])
                                 for site, name, kind, lon, lat in schema.LOCATIONS
                                 if site in schema.ORIGINAL_SAMPLE_COORDINATES])
            cur.executemany("""INSERT INTO quotes(supplier_id,sku,unit_price)
                               SELECT %s,%s,%s WHERE NOT EXISTS(
                                   SELECT 1 FROM quote_versions q
                                   WHERE q.sku=%s AND q.supplier_id=%s)
                               ON CONFLICT DO NOTHING""",
                            [(s, sku, price, sku, s) for s, sku, price, _ in SEED_QUOTES])
        quote_versions.initialize(db)


def _seed_transactions():
    """Insert the demo transactional rows (purchase lines, receipts, orders).

    Idempotent: stable _seed_key ids + ON CONFLICT DO NOTHING. Purchase
    lines that have a matching receipt lot are partially received (a
    po_receipts row), so coverage shows a mix of open and
    partially-received lines. Orders are backdated so the sales history
    spreads over the last 12 weeks.
    """
    from datetime import date, timedelta
    from .decision_records import INVENTORY_SCHEMA
    today = date.today()
    with connect("inventory") as db:
        db.execute(INVENTORY_SCHEMA)
        with db.cursor() as cur:
            cur.executemany("""INSERT INTO purchase_lines(id,po_number,line_number,sku,warehouse_id,
                                  supplier_id,expected_date,qty,unit_price,currency)
                               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                            [(_seed_key("po-" + str(index)), po, line, sku, warehouse,
                              supplier, today + timedelta(days=days), qty, price, "HKD")
                             for index, (po, line, supplier, sku, warehouse, days, qty, price)
                             in enumerate(SEED_PURCHASES)])
    # --- demo seed inserts (also used by reset_demo_data) ---
    receipt_ids = []
    for index, (supplier, warehouse, sku, qty) in enumerate(SEED_RECEIPTS):
        receipt_ids.append(_receive(Receipt(request_id=_seed_key("receipt-" + str(index)),
                                            sku=sku, supplier_id=supplier,
                                            warehouse_id=warehouse, qty=qty)))
    available = {}
    for (supplier, warehouse, sku, qty), receipt_id in zip(SEED_RECEIPTS, receipt_ids):
        available.setdefault((supplier, warehouse, sku), []).append([receipt_id, qty])
    with connect("inventory") as db:
        with db.cursor() as cur:
            for index, (po, line, supplier, sku, warehouse, days, qty, price) in enumerate(SEED_PURCHASES):
                lots = available.get((supplier, warehouse, sku))
                if not lots:
                    continue
                receipt_id, remaining = lots[0]
                link_qty = min(remaining, max(1, qty // 2))
                if link_qty >= qty:
                    link_qty = qty - 1
                if link_qty < 1 or link_qty > remaining:
                    continue
                lots[0][1] = remaining - link_qty
                if lots[0][1] <= 0:
                    lots.pop(0)
                cur.execute("""INSERT INTO po_receipts(id,purchase_id,receipt_id,qty)
                               VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                            (_seed_key("po-receipt-" + str(index)),
                             _seed_key("po-" + str(index)), receipt_id, link_qty))
    # These stable request IDs make startup safe to rerun even after a seed order is corrected.
    for index, (days_ago, warehouse, destination, sku, qty) in enumerate(SEED_ORDERS):
        order_id = _create_order(Order(request_id=_seed_key("order-" + str(index)), sku=sku,
                                       warehouse_id=warehouse, destination_id=destination, qty=qty))
        process_order(order_id)
        if days_ago:
            backdated = today - timedelta(days=days_ago)
            with connect("sales") as db:
                db.execute("UPDATE orders SET created_at=%s WHERE id=%s", (backdated, order_id))
                db.execute("UPDATE order_events SET created_at=%s WHERE order_id=%s", (backdated, order_id))
    # --- end demo seed inserts ---


def initialize(dsn_for):
    from . import stock_control
    global _dsn_for
    _dsn_for = dsn_for
    _seed_catalog()
    with connect("supply") as db:
        products = db.execute("SELECT sku FROM products").fetchall()
        locations = db.execute("SELECT id,kind FROM locations").fetchall()
    for name, migrations in (("inventory",schema.INVENTORY), ("sales",schema.SALES)):
        with connect(name) as db:
            db.execute("SELECT pg_advisory_xact_lock(89763441)")
            db.execute(migrations)
            if name=="inventory":
                db.execute(stock_control.SCHEMA)
            else:
                db.execute("""CREATE TABLE IF NOT EXISTS posting_control
                              (id boolean PRIMARY KEY CHECK (id), paused boolean NOT NULL);
                              INSERT INTO posting_control VALUES(true,false) ON CONFLICT DO NOTHING""")
            with db.cursor() as cur:
                cur.executemany("INSERT INTO product_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                [(row["sku"],) for row in products])
                cur.executemany("INSERT INTO warehouse_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                [(row["id"],) for row in locations if row["kind"]=="warehouse"])
                if name=="sales":
                    cur.executemany("INSERT INTO destination_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                    [(row["id"],) for row in locations if row["kind"] in ("customer","distribution")])
                else:
                    cur.executemany("INSERT INTO supplier_keys VALUES (%s) ON CONFLICT DO NOTHING",
                                    [(row["id"],) for row in locations if row["kind"]=="supplier"])
    with connect("supply") as db:
        db.execute("DELETE FROM pending_location_keys WHERE location_id=ANY(%s)",
                   ([row["id"] for row in locations],))
    _seed_transactions()


def reset_demo_data():
    seed_po_ids = [_seed_key("po-" + str(i)) for i in range(len(SEED_PURCHASES))]
    seed_receipt_request_ids = [
        _seed_key("receipt-" + str(i)) for i in range(len(SEED_RECEIPTS))
    ]
    seed_order_request_ids = [
        _seed_key("order-" + str(i)) for i in range(len(SEED_ORDERS))
    ]

    seed_quote_pairs = []
    for quote in SEED_QUOTES:
        if isinstance(quote, dict):
            pair = (quote["supplier_id"], quote["sku"])
        else:
            pair = (quote[0], quote[1])
        if pair not in seed_quote_pairs:
            seed_quote_pairs.append(pair)

    deleted = {}

    with connect("sales") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")
        rows = db.execute(
            "SELECT id FROM orders WHERE request_id = ANY(%s)",
            (seed_order_request_ids,),
        ).fetchall()
        seed_order_ids = [row["id"] for row in rows]

    with connect("inventory") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")

        cur = db.execute(
            "DELETE FROM lot_movements WHERE order_id = ANY(%s)",
            (seed_order_ids,),
        )
        deleted["lot_movements"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM shipments WHERE order_id = ANY(%s)",
            (seed_order_ids,),
        )
        deleted["shipments"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM po_receipts WHERE purchase_id = ANY(%s)",
            (seed_po_ids,),
        )
        deleted["po_receipts"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM purchase_amendments WHERE purchase_id = ANY(%s)",
            (seed_po_ids,),
        )
        deleted["purchase_amendments"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM delivery_impact_events WHERE purchase_id = ANY(%s)",
            (seed_po_ids,),
        )
        deleted["delivery_impact_events"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM invoice_lines WHERE purchase_id = ANY(%s)",
            (seed_po_ids,),
        )
        deleted["invoice_lines"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM lot_costs WHERE receipt_id IN ("
            "SELECT receipt_id FROM lots WHERE request_id = ANY(%s)"
            ")",
            (seed_receipt_request_ids,),
        )
        deleted["lot_costs"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM stock_counts WHERE receipt_id IN ("
            "SELECT receipt_id FROM lots WHERE request_id = ANY(%s)"
            ")",
            (seed_receipt_request_ids,),
        )
        deleted["stock_counts"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM purchase_lines WHERE id = ANY(%s)",
            (seed_po_ids,),
        )
        deleted["purchase_lines"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM lots WHERE request_id = ANY(%s)",
            (seed_receipt_request_ids,),
        )
        deleted["lots"] = cur.rowcount

    with connect("sales") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")

        cur = db.execute(
            "DELETE FROM order_events WHERE order_id = ANY(%s)",
            (seed_order_ids,),
        )
        deleted["order_events"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM corrections WHERE order_id = ANY(%s)",
            (seed_order_ids,),
        )
        deleted["corrections"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM sale_prices WHERE order_id = ANY(%s)",
            (seed_order_ids,),
        )
        deleted["sale_prices"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM orders WHERE request_id = ANY(%s)",
            (seed_order_request_ids,),
        )
        deleted["orders"] = cur.rowcount

    with connect("supply") as db:
        db.execute("SELECT pg_advisory_xact_lock(89763441)")

        cur = db.execute(
            "DELETE FROM quote_publications WHERE (supplier_id, sku) = ANY(%s)",
            (seed_quote_pairs,),
        )
        deleted["quote_publications"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM quote_versions WHERE (supplier_id, sku) = ANY(%s)",
            (seed_quote_pairs,),
        )
        deleted["quote_versions"] = cur.rowcount

        cur = db.execute(
            "DELETE FROM quotes WHERE (supplier_id, sku) = ANY(%s)",
            (seed_quote_pairs,),
        )
        deleted["quotes"] = cur.rowcount

    _seed_catalog()
    _seed_transactions()

    return {
        "purchase_lines": deleted["purchase_lines"],
        "lots": deleted["lots"],
        "orders": deleted["orders"],
        "quotes": deleted["quotes"],
    }


def _match_request(row, values):
    if any(row[key] != value for key,value in values.items()):
        raise HTTPException(409, "This request ID was already used for different values.")


def _receive(receipt):
    with connect("inventory") as db:
        db.execute("""INSERT INTO lots(request_id,sku,supplier_id,warehouse_id,received_qty,remaining_qty)
                      VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING""",
                   (receipt.request_id,receipt.sku,receipt.supplier_id,receipt.warehouse_id,
                    receipt.qty,receipt.qty))
        row = db.execute("SELECT * FROM lots WHERE request_id=%s",(receipt.request_id,)).fetchone()
        _match_request(row,dict(sku=receipt.sku,supplier_id=receipt.supplier_id,
                                warehouse_id=receipt.warehouse_id,received_qty=receipt.qty))
        return row["receipt_id"]


def validated_picks(sku, warehouse_id, qty, selected):
    picks = [p.model_dump() for p in sorted(selected, key=lambda p:p.lot_id)]
    if picks:
        ids = [p["lot_id"] for p in picks]
        if sum(p["qty"] for p in picks) != qty or len(set(ids)) != len(ids):
            raise HTTPException(422,"Choose distinct lots and allocate exactly the order quantity.")
        with connect("inventory") as inventory:
            count = inventory.execute("""SELECT count(*) AS n FROM lots
                WHERE lot_id=ANY(%s) AND sku=%s AND warehouse_id=%s""",
                (ids, sku, warehouse_id)).fetchone()["n"]
        if count != len(ids):
            raise HTTPException(422,"Every picked lot must belong to the selected product and warehouse.")
    return picks


def _create_order(order):
    picks = validated_picks(order.sku, order.warehouse_id, order.qty, order.picks)
    with connect("sales") as db:
        db.execute("""INSERT INTO orders(request_id,sku,warehouse_id,destination_id,qty,picks)
                      VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING""",
                   (order.request_id,order.sku,order.warehouse_id,order.destination_id,order.qty,Jsonb(picks)))
        row = db.execute("SELECT * FROM orders WHERE request_id=%s",(order.request_id,)).fetchone()
        _match_request(row,dict(sku=order.sku,warehouse_id=order.warehouse_id,
                                destination_id=order.destination_id,initial_qty=order.qty,picks=picks))
        return row["id"]


def _pick_lots(db, event, needed):
    """Select all units or none. A negative need reverses this order's last picks."""
    if needed == 0:
        return []
    if needed > 0 and event["picks"]:
        amounts = {p["lot_id"]:p["qty"] for p in event["picks"]}
        rows = db.execute("""SELECT lot_id,receipt_id,remaining_qty FROM lots
            WHERE lot_id=ANY(%s) AND warehouse_id=%s AND sku=%s FOR UPDATE""",
            (list(amounts),event["warehouse_id"],event["sku"])).fetchall()
        if (len(rows)!=len(amounts) or sum(amounts.values())!=needed
                or any(r["remaining_qty"]<amounts[r["lot_id"]] for r in rows)):
            return None
        return [(r["receipt_id"],amounts[r["lot_id"]]) for r in rows]
    if needed > 0:
        choices = db.execute("""SELECT receipt_id,remaining_qty AS available FROM lots
            WHERE warehouse_id=%s AND sku=%s AND remaining_qty>0
            ORDER BY created_at,receipt_id FOR UPDATE""",
            (event["warehouse_id"],event["sku"])).fetchall()
    else:
        choices = db.execute("""SELECT l.receipt_id,sum(m.shipped_delta) AS available
            FROM lot_movements m JOIN lots l USING(receipt_id) WHERE m.order_id=%s
            GROUP BY l.receipt_id,l.created_at HAVING sum(m.shipped_delta)>0
            ORDER BY l.created_at DESC,l.receipt_id DESC""",(event["id"],)).fetchall()
    remaining = abs(needed)
    picks = []
    for lot in choices:
        units = min(remaining,lot["available"])
        picks.append((lot["receipt_id"],units if needed>0 else -units))
        remaining -= units
        if remaining==0:
            break
    return None if remaining else picks


def _post_to_inventory(event):
    with connect("inventory") as db:
        # Guard the actual stock test and decrement together for this warehouse/product.
        db.execute("SELECT pg_advisory_xact_lock(hashtext(%s),hashtext(%s))",
                   (event["warehouse_id"],event["sku"]))
        key = (event["id"],event["revision"])
        if db.execute("SELECT 1 FROM shipments WHERE order_id=%s AND revision=%s",key).fetchone():
            return True
        shipped = db.execute("""SELECT coalesce(sum(shipped_delta),0) AS qty
                               FROM lot_movements WHERE order_id=%s""",(event["id"],)).fetchone()["qty"]
        picks = _pick_lots(db,event,event["qty"]-shipped)
        if picks is None:
            return False
        db.execute("""INSERT INTO shipments(order_id,revision,sku,warehouse_id,destination_id,target_qty)
                      VALUES (%s,%s,%s,%s,%s,%s)""",
                   (*key,event["sku"],event["warehouse_id"],event["destination_id"],event["qty"]))
        for receipt_id, delta in picks:
            db.execute("UPDATE lots SET remaining_qty=remaining_qty-%s WHERE receipt_id=%s",
                       (delta,receipt_id))
            db.execute("INSERT INTO lot_movements VALUES (%s,%s,%s,%s)",(*key,receipt_id,delta))
    return True


def process_order(order_id):
    """Commit stock first and acknowledge second. The stock-side event key survives crashes."""
    with connect("sales") as db:
        if db.execute("SELECT paused FROM posting_control WHERE id FOR SHARE").fetchone()["paused"]:
            return False
        event = db.execute("""SELECT o.id,o.sku,o.warehouse_id,o.destination_id,
            coalesce(e.override_picks,o.picks) AS picks,e.qty,e.revision
            FROM orders o JOIN order_events e ON o.id=e.order_id AND e.revision=o.revision
            WHERE o.id=%s AND o.status='pending' AND NOT e.posted
            FOR UPDATE OF o,e SKIP LOCKED""",(order_id,)).fetchone()
        if not event:
            return False
        try:
            posted = _post_to_inventory(event)
            reason = None if posted else "shortage"
        except psycopg.OperationalError:
            posted, reason = False, "waiting"
        db.execute("UPDATE orders SET status=%s,reason=%s WHERE id=%s",
                   ("shipped" if posted else "pending",reason,order_id))
        db.execute("""UPDATE order_events SET posted=%s,last_attempt=clock_timestamp()
                      WHERE order_id=%s AND revision=%s""",(posted,order_id,event["revision"]))
    return posted


def process_pending():
    # An unavailable catalog must not prevent already accepted orders from shipping.
    try:
        with connect("supply") as db:
            pending_locations = db.execute("""SELECT l.id,l.kind FROM pending_location_keys p
                JOIN locations l ON l.id=p.location_id ORDER BY p.created_at LIMIT 16""").fetchall()
        for location in pending_locations:
            _sync_location(location)
    except psycopg.OperationalError:
        log.warning("Location key propagation will retry")
    with connect("sales") as db:
        events = db.execute("""SELECT order_id FROM order_events WHERE NOT posted
            ORDER BY last_attempt NULLS FIRST,created_at LIMIT 40""").fetchall()
    return sum(process_order(event["order_id"]) for event in events)


def _sync_location(location):
    registry = {
        "supplier": [("inventory","supplier_keys")],
        "warehouse": [("sales","warehouse_keys"),("inventory","warehouse_keys")],
        "customer": [("sales","destination_keys")],
        "distribution": [("sales","destination_keys")],
    }
    for database, table in registry[location["kind"]]:
        with connect(database) as db:
            statement = psycopg.sql.SQL("INSERT INTO {}(id) VALUES (%s) ON CONFLICT DO NOTHING")
            db.execute(statement.format(psycopg.sql.Identifier(table)), (location["id"],))
    with connect("supply") as db:
        db.execute("DELETE FROM pending_location_keys WHERE location_id=%s", (location["id"],))


@router.post("/locations",status_code=201)
def register_location(location: Location):
    details = location.model_dump()
    with connect("supply") as db:
        inserted = db.execute("""INSERT INTO locations(id,name,kind,lon,lat)
            VALUES (%(id)s,%(name)s,%(kind)s,%(lon)s,%(lat)s) ON CONFLICT(id) DO NOTHING
            RETURNING id""",details).fetchone()
        if inserted:
            db.execute("INSERT INTO pending_location_keys(location_id) VALUES (%s)",(location.id,))
        else:
            saved = db.execute("SELECT * FROM locations WHERE id=%s",(location.id,)).fetchone()
            if any(saved[key] != value for key,value in details.items()):
                raise HTTPException(409,"This location ID already belongs to a different location.")
    try:
        _sync_location(details)
    except psycopg.OperationalError:
        raise HTTPException(503,"Location recorded, but its keys are awaiting synchronization. Retry the same values.")
    return {"id":location.id}


@router.post("/receipts",status_code=201)
def receive(receipt: Receipt):
    try:
        receipt_id = _receive(receipt)
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(422,"Unknown product, supplier or warehouse.")
    # The durable receipt has already committed. Background processing can also retry later.
    try:
        process_pending()
    except psycopg.OperationalError:
        log.warning("Sales database unavailable during receipt processing")
    return {"id":receipt_id}


@router.post("/orders",status_code=201)
def sell(order: Order):
    try:
        order_id = _create_order(order)
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(422,"Unknown product, warehouse or destination.")
    process_order(order_id)
    return {"id":order_id}


@router.post("/orders/{order_id}/correct")
def correct(order_id: DatabaseText, correction: Correction):
    note = correction.reason.strip()
    if not note:
        raise HTTPException(422,"Enter a correction reason.")
    with connect("sales") as db:
        row = db.execute("SELECT * FROM orders WHERE id=%s FOR UPDATE",(order_id,)).fetchone()
        if row is None:
            raise HTTPException(404,"Order not found.")
        intent = dict(order_id=order_id,base_revision=correction.revision,qty=correction.qty,note=note)
        # Claim the retry key before mutating the order. Concurrent duplicate requests serialize.
        inserted = db.execute("""INSERT INTO corrections(request_id,order_id,base_revision,qty,note)
             VALUES (%s,%s,%s,%s,%s) ON CONFLICT(request_id) DO NOTHING RETURNING request_id""",
             (correction.request_id,order_id,correction.revision,correction.qty,note)).fetchone()
        if not inserted:
            saved = db.execute("SELECT * FROM corrections WHERE request_id=%s",(correction.request_id,)).fetchone()
            _match_request(saved,intent)
        else:
            if row["revision"]!=correction.revision or row["status"]!="shipped":
                raise HTTPException(409,"Order changed or is awaiting stock. Refresh first.")
            if correction.qty>=row["qty"]:
                raise HTTPException(422,"Enter a lower shipped quantity for a return to the source lots.")
            db.execute("UPDATE orders SET qty=%s,correction_note=%s WHERE id=%s",
                       (correction.qty,note,order_id))
    process_order(order_id)
    return {"id":order_id}


@router.put("/orders/{order_id}/picks")
def change_picks(order_id: DatabaseText, change: PickChange):
    with connect("sales") as db:
        row = db.execute("""SELECT o.sku,o.warehouse_id,o.qty,o.status,o.revision,o.picks,
            e.override_picks,e.pick_version FROM orders o JOIN order_events e
            ON (o.id,o.revision)=(e.order_id,e.revision) WHERE o.id=%s FOR UPDATE OF o,e""",
            (order_id,)).fetchone()
        if row is None:
            raise HTTPException(404, "Order not found.")
        selected = validated_picks(row["sku"], row["warehouse_id"], row["qty"], change.picks)
        if row["pick_version"] == change.pick_version + 1 and row["override_picks"] == selected:
            return {"id":order_id}
        if (row["pick_version"] != change.pick_version or row["revision"] != 1
                or row["status"] != "pending" or not row["picks"]):
            raise HTTPException(409, "订单或拣货方案已变更，请刷新。 / Order or picks changed. Refresh first.")
        # The sales row lock serializes this edit with posting. Inventory may have
        # committed a shipment before the sales acknowledgment was interrupted.
        with connect("inventory") as inventory:
            if inventory.execute("SELECT 1 FROM shipments WHERE order_id=%s", (order_id,)).fetchone():
                raise HTTPException(409, "库存已出库，请刷新回执。 / Shipment already posted.")
        db.execute("""UPDATE order_events SET override_picks=%s,pick_version=pick_version+1
            WHERE order_id=%s AND revision=1""", (Jsonb(selected), order_id))
    process_order(order_id)
    return {"id":order_id}


def read_allocations(db):
    return db.execute("""SELECT m.order_id,l.lot_id,l.receipt_id,l.sku,l.supplier_id,
        l.warehouse_id,s.destination_id,sum(m.shipped_delta)::bigint AS qty
        FROM lot_movements m JOIN lots l USING(receipt_id)
        JOIN shipments s ON (s.order_id,s.revision)=(m.order_id,m.revision)
        GROUP BY m.order_id,l.receipt_id,l.lot_id,l.sku,l.supplier_id,l.warehouse_id,s.destination_id
        HAVING sum(m.shipped_delta)>0 ORDER BY m.order_id,l.receipt_id""").fetchall()


def warehouse_balances(products, locations, lots):
    stock = defaultdict(int)
    for lot in lots:
        stock[(lot["sku"], lot["warehouse_id"])] += lot["remaining_qty"]
    return [dict(sku=p["sku"], warehouse_id=loc["id"], qty=stock[(p["sku"], loc["id"])])
            for p in products for loc in locations if loc["kind"] == "warehouse"]


@contextmanager
def business_snapshot(sources=("supply", "sales", "inventory"), *, inventory_catalog=False):
    # Hold the catalog and sales records stable until the inventory snapshot is captured.
    # EXCLUSIVE also waits for any posting worker that already took SELECT FOR UPDATE.
    with ExitStack() as stack:
        supply = sales = inventory = None
        if "supply" in sources or (inventory_catalog and "inventory" in sources):
            supply = stack.enter_context(connect("supply"))
            if "supply" in sources:
                supply.execute("LOCK TABLE products,locations,quotes,pending_location_keys IN SHARE MODE")
            else:
                supply.execute("LOCK TABLE products,locations,pending_location_keys IN SHARE MODE")
        if "sales" in sources:
            sales = stack.enter_context(connect("sales"))
            sales.execute("LOCK TABLE orders IN EXCLUSIVE MODE")
            sales.execute("LOCK TABLE order_events,corrections IN SHARE MODE")
        if "inventory" in sources:
            inventory = stack.enter_context(connect("inventory"))
            inventory.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        yield supply, sales, inventory


def read_state(sources=("supply","sales","inventory")):
    """Read only the selected local sources, holding their snapshots consistently."""
    from . import price_analysis, quote_versions
    products, locations, quotes, orders, revisions, lots, allocations, balances = [], [], [], [], [], [], [], []
    extra = {}
    paused = None
    if "supply" in sources:
        with connect("supply") as db:
            quote_versions.refresh_dates(db)
    with business_snapshot(sources) as (supply, sales, inventory):
        if supply is not None:
            extra = price_analysis.read_inputs(supply)
            extra["quote_version_terms"] = quote_versions.public_terms(supply)
            products = supply.execute("SELECT sku,name,unit FROM products ORDER BY sku").fetchall()
            locations = supply.execute("""SELECT * FROM locations l WHERE NOT EXISTS
                (SELECT 1 FROM pending_location_keys p WHERE p.location_id=l.id) ORDER BY id""").fetchall()
            quotes = supply.execute("""SELECT supplier_id,sku,unit_price::float8,unit_price::text AS unit_price_exact,currency
                                   FROM quotes ORDER BY sku,supplier_id""").fetchall()
        if sales is not None:
            paused = sales.execute("SELECT paused FROM posting_control WHERE id").fetchone()["paused"]
            orders = sales.execute("""SELECT o.id,o.sku,o.warehouse_id,o.destination_id,o.qty,o.status,o.reason,
                o.initial_qty,o.revision,o.created_at,coalesce(e.override_picks,o.picks) AS picks,e.pick_version
                FROM orders o JOIN order_events e ON (o.id,1)=(e.order_id,e.revision)
                ORDER BY o.created_at DESC,o.id""").fetchall()
            revisions = sales.execute("""SELECT order_id,revision,qty,note,posted,created_at FROM order_events
                                       ORDER BY created_at DESC,order_id""").fetchall()
        if inventory is not None:
            lots = inventory.execute("""SELECT lot_id,receipt_id,sku,supplier_id,warehouse_id,
                received_qty,remaining_qty,created_at FROM lots ORDER BY created_at DESC,receipt_id""").fetchall()
            allocations = read_allocations(inventory)
            if supply is None:
                keys = inventory.execute("SELECT id AS sku FROM product_keys ORDER BY id").fetchall()
                warehouses = inventory.execute("SELECT id,'warehouse' AS kind FROM warehouse_keys ORDER BY id").fetchall()
                balances = warehouse_balances(keys, warehouses, lots)
            else:
                balances = warehouse_balances(products, locations, lots)
    quantities = defaultdict(int)
    if "inventory" in sources:
        for row in allocations:
            quantities[row["order_id"]] += row["qty"]
    else:
        # The selected sales ledger retains the last acknowledgment even when
        # inventory is hidden, unavailable or supplied by another system.
        last_posted = {}
        for row in revisions:
            if row["posted"] and row["revision"] > last_posted.get(row["order_id"], 0):
                quantities[row["order_id"]] = row["qty"]
                last_posted[row["order_id"]] = row["revision"]
    for order in orders:
        order["shipped_qty"] = quantities[order["id"]]
        order["created_at"] = order["created_at"].isoformat()
    for row in revisions:
        row["created_at"] = row["created_at"].isoformat()
    receipts = []
    for lot in lots:
        lot["created_at"] = lot["created_at"].isoformat()
        receipts.append(dict(id=lot["receipt_id"],lot_id=lot["lot_id"],sku=lot["sku"],
                             supplier_id=lot["supplier_id"],warehouse_id=lot["warehouse_id"],
                             qty=lot["received_qty"],created_at=lot["created_at"]))
    demo_data = (any(row["id"] in SEED_SUPPLIER_IDS for row in locations)
                 or any(row["sku"] in SEED_SKU_IDS for row in products))
    return dict(products=products,locations=locations,quotes=quotes,receipts=receipts,lots=lots,
                orders=orders,allocations=allocations,balances=balances,revisions=revisions,posting_paused=paused,
                demo_data=demo_data,**extra)
