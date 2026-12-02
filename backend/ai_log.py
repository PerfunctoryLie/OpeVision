"""Persistent log of AI suggestion follow/override decisions."""

from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter
from pydantic import BaseModel, Field, StringConstraints
from psycopg.types.json import Jsonb

from . import domain

router = APIRouter(prefix="/api/ai/log")


class LogEntry(BaseModel):
    sku: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    warehouse_id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    suggestion_kind: str = Field(default="purchase", max_length=40)
    suggested_qty: Decimal = Field(ge=0, max_digits=16, decimal_places=4, allow_inf_nan=False)
    decision: Literal["followed", "overridden"]
    actual_qty: Decimal | None = Field(default=None, ge=0, max_digits=16, decimal_places=4, allow_inf_nan=False)
    note: str = Field(default="", max_length=500)
    context: dict = Field(default_factory=dict)


def _row_to_response(row):
    return {
        "id": row["id"],
        "sku": row["sku"],
        "warehouse_id": row["warehouse_id"],
        "suggestion_kind": row["suggestion_kind"],
        "suggested_qty": float(row["suggested_qty"]),
        "decision": row["decision"],
        "actual_qty": float(row["actual_qty"]) if row["actual_qty"] is not None else None,
        "note": row["note"],
        "context": row["context"],
        "created_at": row["created_at"].isoformat(),
    }


@router.post("")
def create_log_entry(entry: LogEntry):
    with domain.connect("supply") as db:
        row = db.execute(
            """
            INSERT INTO ai_suggestion_log (
                sku, warehouse_id, suggestion_kind, suggested_qty,
                decision, actual_qty, note, context
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING id, created_at
            """,
            (
                entry.sku,
                entry.warehouse_id,
                entry.suggestion_kind,
                entry.suggested_qty,
                entry.decision,
                entry.actual_qty,
                entry.note,
                Jsonb(entry.context),
            ),
        ).fetchone()

    return {
        "id": row["id"],
        "sku": entry.sku,
        "warehouse_id": entry.warehouse_id,
        "suggestion_kind": entry.suggestion_kind,
        "suggested_qty": float(entry.suggested_qty),
        "decision": entry.decision,
        "actual_qty": float(entry.actual_qty) if entry.actual_qty is not None else None,
        "note": entry.note,
        "context": entry.context,
        "created_at": row["created_at"].isoformat(),
    }


@router.get("")
def list_log_entries(limit: int = 100, sku: str | None = None):
    limit = max(1, min(limit, 500))

    sql = """
        SELECT id, sku, warehouse_id, suggestion_kind, suggested_qty,
               decision, actual_qty, note, context, created_at
        FROM ai_suggestion_log
    """
    params = []

    if sku is not None:
        sql += " WHERE sku = %s"
        params.append(sku)

    sql += " ORDER BY created_at DESC, id DESC LIMIT %s"
    params.append(limit)

    with domain.connect("supply") as db:
        rows = db.execute(sql, params).fetchall()

    return {"rows": [_row_to_response(row) for row in rows]}
