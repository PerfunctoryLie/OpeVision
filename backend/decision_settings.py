"""Persist planning assumptions per source combination, independent of business posting."""
import hashlib
import json
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import connections, market_connection, writeback
from .runtime import DATA

router = APIRouter(prefix="/api/decision/settings")
Group = Literal["planning", "sourcing", "operations", "ledger"]


class Edit(BaseModel):
    binding: str = Field(max_length=170)
    revision: int = Field(ge=0)
    settings: dict


def settings_path(group, binding):
    target = writeback.target_signature(connections.load())
    market = market_connection.current()
    market_id = "" if market["mode"] == "removed" else connections.scope_id("market", market)
    if binding != target + ":" + market_id:
        raise HTTPException(409, "数据源已变更，请刷新工作台。 / Source changed. Refresh the workspace.")
    key = hashlib.sha256(binding.encode()).hexdigest()
    return DATA / "decision-settings" / f"{key}-{group}.json"


def load(path):
    try:
        return json.loads(path.read_text(encoding="utf8"))
    except FileNotFoundError:
        return {"revision": 0, "settings": {}}


@router.get("/{group}")
def get(group: Group, binding: str):
    with connections.settings_io:
        return load(settings_path(group, binding))


@router.put("/{group}")
def save(group: Group, edit: Edit):
    with connections.settings_io:
        path = settings_path(group, edit.binding)
        previous = load(path)
        if edit.settings == previous["settings"]:
            return previous
        if edit.revision != previous["revision"]:
            raise HTTPException(409, "其他窗口已保存此方案，请刷新后再编辑。 / Scenario changed in another window. Refresh before editing.")
        result = {"revision": edit.revision + 1, "settings": edit.settings}
        try:
            encoded = json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf8")
        except (ValueError, UnicodeError, RecursionError) as exc:
            raise HTTPException(422, "方案格式无效。 / Invalid scenario values.") from exc
        if len(encoded) > 1_048_576:
            raise HTTPException(413, "方案超过 1 MiB。 / Scenario exceeds 1 MiB.")
        path.parent.mkdir(exist_ok=True, parents=True)
        temp = path.with_suffix(".tmp")
        temp.write_bytes(encoded)
        temp.replace(path)
        return result
