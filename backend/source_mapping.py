"""Translate custom JSON object keys to the workspace's validated snapshot schema."""
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

Path = Annotated[str, Field(min_length=1,max_length=240)]
MISSING = object()


class TableMap(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: Path | None = None
    columns: dict[str,Path] = Field(default_factory=dict,max_length=60)
    row_columns: dict[str,Path] = Field(default_factory=dict,max_length=60)


def schema(source):
    from .connections import TABLES
    models = TABLES[source].copy()
    if source == "supply":
        from .price_analysis import MaterialCost, PublishedTerms, QuoteTier
        from .supplier_analysis import Series, Observation
        models.update(quote_version_terms=PublishedTerms,quote_tiers=QuoteTier, material_costs=MaterialCost, supplier_observations=Series)
    result = {name:{"columns":list(model.model_fields),
                    "required_columns":[f for f,info in model.model_fields.items() if info.is_required()],
                    "optional":name not in TABLES[source]}
              for name,model in models.items()}
    if source == "supply":
        result["supplier_observations"]["row_columns"] = list(Observation.model_fields)
    return result


def check_mapping(source, mapping):
    if not mapping:
        return
    spec = schema(source)
    for table, entry in mapping.items():
        if (table not in spec or set(entry.get("columns",{}))-set(spec[table]["columns"])
                or set(entry.get("row_columns",{}))-set(spec[table].get("row_columns",[]))):
            raise HTTPException(422, "未知目标表或字段 / Unknown target table or column")


def lookup(record, path):
    # A literal key, including a period, takes precedence; /a/b is a JSON Pointer.
    if not path.startswith("/"):
        if isinstance(record,dict) and path in record:
            return record[path]
        keys = path.split(".")
    else:
        keys = [k.replace("~1","/").replace("~0","~") for k in path[1:].split("/")]
    for key in keys:
        if isinstance(record,dict) and key in record:
            record = record[key]
        elif isinstance(record,list) and key.isascii() and key.isdecimal() and (key == "0" or not key.startswith("0")):
            index = int(key)
            if index >= len(record):
                return MISSING
            record = record[index]
        else:
            return MISSING
    return record


def columns(original, overrides):
    if not isinstance(original,dict):
        return original
    mapped = original.copy()
    for target,path in overrides.items():
        value = lookup(original,path)
        if value is MISSING:
            mapped.pop(target,None)
        else:
            mapped[target] = value
    return mapped


def translate(payload, mapping):
    if not mapping or not isinstance(payload,dict):
        return payload
    result = payload.copy()
    for table,entry in mapping.items():
        rows = lookup(payload,entry.get("path") or table)
        if not isinstance(rows,list):
            raise HTTPException(502, f"映射的 {table} 路径没有返回数组 / Mapped table is missing or invalid")
        mapped = [columns(row,entry.get("columns",{})) for row in rows]
        child_map = entry.get("row_columns")
        if child_map:
            for row in mapped:
                if isinstance(row,dict) and isinstance(row.get("rows"),list):
                    row["rows"] = [columns(child,child_map) for child in row["rows"]]
        result[table] = mapped
    return result
