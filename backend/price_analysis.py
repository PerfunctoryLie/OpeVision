"""Quantity breaks and source-dated material cost cards for the supplier database."""
from datetime import date
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, ValidationError

from . import domain

router = APIRouter(prefix="/api/pricing")
SCHEMA = """
CREATE TABLE IF NOT EXISTS quote_tiers (
    sku text NOT NULL, supplier_id text NOT NULL, min_qty integer NOT NULL CHECK (min_qty > 1),
    unit_price numeric(30,18) NOT NULL CHECK (unit_price > 0),
    PRIMARY KEY(sku,supplier_id,min_qty),
    FOREIGN KEY(supplier_id,sku) REFERENCES quotes(supplier_id,sku) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS material_costs (
    sku text PRIMARY KEY REFERENCES products(sku), material text NOT NULL,
    kg_per_unit numeric(12,6) NOT NULL CHECK (kg_per_unit > 0),
    price_per_kg numeric(12,4) NOT NULL CHECK (price_per_kg > 0),
    other_per_unit numeric(12,4) NOT NULL CHECK (other_per_unit >= 0),
    currency text NOT NULL, as_of date NOT NULL, source text NOT NULL
);
"""
Text = Annotated[str, Field(min_length=1, max_length=160, pattern=r"^[^\x00]+$")]
Money = Annotated[Decimal, Field(gt=0, max_digits=12, decimal_places=2)]
Currency = Annotated[str, Field(pattern="^[A-Z]{3}$")]


CataloguePrice = Annotated[Decimal, Field(gt=0,max_digits=30,decimal_places=18)]


class PublishedTerms(BaseModel):
    sku: Text
    supplier_id: Text
    revision: int = Field(ge=1)
    moq: int | None = Field(default=None,ge=1,le=1_000_000_000)
    pack_size: int | None = Field(default=None,ge=1,le=1_000_000_000)
    freight: str = "unknown"
    freight_amount: Decimal | None = Field(default=None,ge=0)
    effective_from: date | None = None
    effective_to: date | None = None


class QuoteTier(BaseModel):
    sku: Text
    supplier_id: Text
    min_qty: int = Field(ge=2, le=1_000_000, strict=True)
    unit_price: CataloguePrice


class MarketPrice(BaseModel):
    material: Text
    price_per_kg: Decimal = Field(gt=0, max_digits=12, decimal_places=4)
    currency: Currency
    as_of: date
    source: Text


class MaterialCost(MarketPrice):
    sku: Text
    kg_per_unit: Decimal = Field(gt=0, max_digits=12, decimal_places=6)
    other_per_unit: Decimal = Field(ge=0, max_digits=12, decimal_places=4)


class TierChange(BaseModel):
    sku: Text
    supplier_id: Text
    min_qty: int = Field(ge=2, le=1_000_000, strict=True)
    unit_price: Money | None
    previous_price: CataloguePrice | None


class CostChange(BaseModel):
    card: MaterialCost
    previous: MaterialCost | None


def checked_rows(payload, table, model, keys, required=False):
    values = payload.get(table, [] if not required else None) if isinstance(payload, dict) else None
    if not isinstance(values, list):
        raise HTTPException(502, f"需要数据数组 / Expected array: {table}")
    rows = []
    seen = set()
    for index, value in enumerate(values, 1):
        try:
            row = model.model_validate(value).model_dump(mode="json")
        except ValidationError:
            raise HTTPException(502, f"{table} 第 {index} 行无效 / Invalid row {index}") from None
        key = tuple(row[k] for k in keys)
        if key in seen:
            raise HTTPException(502, f"{table} 第 {index} 行编号重复 / Duplicate key in row {index}")
        seen.add(key)
        rows.append(row)
    return rows


def optional_inputs(payload):
    return {"quote_version_terms": checked_rows(payload,"quote_version_terms",PublishedTerms,("sku","supplier_id")),
            "quote_tiers": checked_rows(payload, "quote_tiers", QuoteTier, ("sku","supplier_id","min_qty")),
            "material_costs": checked_rows(payload, "material_costs", MaterialCost, ("sku",))}


def read_inputs(db):
    db.execute("LOCK TABLE quote_tiers,material_costs IN SHARE MODE")
    return {"quote_tiers": db.execute("SELECT *,unit_price::text AS unit_price_exact FROM quote_tiers ORDER BY sku,supplier_id,min_qty").fetchall(),
            "material_costs": db.execute("SELECT * FROM material_costs ORDER BY sku").fetchall()}


def changed():
    return HTTPException(409, "数据已变更，请刷新后重试。 / Data changed. Refresh and retry.")


@router.put("/tier")
def set_tier(change: TierChange):
    from . import quote_versions
    with domain.connect("supply") as db:
        quote_versions.edit_catalogue(db,change,tier=True)
    return {"saved": True}


@router.put("/material")
def set_cost(change: CostChange):
    card = change.card
    with domain.connect("supply") as db:
        if not db.execute("SELECT 1 FROM products WHERE sku=%s FOR UPDATE", (card.sku,)).fetchone():
            raise HTTPException(404, "未知商品 / Unknown SKU")
        current = db.execute("SELECT * FROM material_costs WHERE sku=%s", (card.sku,)).fetchone()
        if (MaterialCost(**current) if current else None) != change.previous:
            raise changed()
        db.execute("""INSERT INTO material_costs(sku,material,kg_per_unit,price_per_kg,other_per_unit,currency,as_of,source)
            VALUES(%(sku)s,%(material)s,%(kg_per_unit)s,%(price_per_kg)s,%(other_per_unit)s,%(currency)s,%(as_of)s,%(source)s)
            ON CONFLICT (sku) DO UPDATE SET material=EXCLUDED.material,kg_per_unit=EXCLUDED.kg_per_unit,
            price_per_kg=EXCLUDED.price_per_kg,other_per_unit=EXCLUDED.other_per_unit,currency=EXCLUDED.currency,
            as_of=EXCLUDED.as_of,source=EXCLUDED.source""", card.model_dump())
    return {"saved": True}


@router.delete("/material")
def remove_cost(previous: MaterialCost):
    with domain.connect("supply") as db:
        db.execute("SELECT 1 FROM products WHERE sku=%s FOR UPDATE", (previous.sku,))
        current = db.execute("SELECT * FROM material_costs WHERE sku=%s", (previous.sku,)).fetchone()
        if not current or MaterialCost(**current) != previous:
            raise changed()
        db.execute("DELETE FROM material_costs WHERE sku=%s", (previous.sku,))
    return {"removed":True}
