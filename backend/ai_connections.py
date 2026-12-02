"""The selected chat-completions connection. Credentials never enter public metadata."""
import asyncio
import hashlib
import hmac
import ipaddress
import json
import os
import threading
from http.client import HTTPException as TransportError
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from fastapi import APIRouter, HTTPException
from fastapi import Request as WebRequest

from .credentials import encrypt_text, decrypt_text
from .runtime import DATA

FILE = DATA / "ai-connection.dpapi"
DEEPSEEK = "https://api.deepseek.com"
DEFAULT = dict(mode="local", label="", base_url="", model="", api_key="", source="default")
lock = threading.RLock()
_scope_secret = os.urandom(32)
router = APIRouter(prefix="/api/ai/connection")


def profile_id(config):
    identity = json.dumps([config["base_url"], config["model"]], ensure_ascii=False)
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:24]


def empty_store():
    return {"version": 2, "profiles": {}, "selected": None, "remote": False, "use_env": False}


class UnreadableModelCredentials(HTTPException):
    def __init__(self):
        super().__init__(503, "当前 Windows 用户无法解密模型配置。请在连接中心清除旧配置，再重新填写模型和密钥。 / "
                             "Reset the unreadable model settings in Connections, then re-enter the model and key.")


def load_store():
    try:
        data = FILE.read_text(encoding="ascii")
    except FileNotFoundError:
        return {**empty_store(), "selected": "environment", "remote": True, "use_env": True}
    except UnicodeError:
        raise UnreadableModelCredentials() from None
    except OSError:
        raise HTTPException(503, "无法读取模型配置 / Cannot read saved model settings") from None
    try:
        record = json.loads(decrypt_text(data))
        if record.get("version") == 2:
            return record
        # Read the original single-model file without rewriting it during GET.
        store = empty_store()
        if record["model"] and record["base_url"]:
            key = profile_id(record)
            store["profiles"][key] = {**record, "mode": "remote", "source": "saved"}
            store.update(selected=key, remote=record["mode"]=="remote")
        return store
    except (OSError, ValueError, UnicodeError, KeyError, AttributeError, TypeError):
        raise UnreadableModelCredentials() from None


def choices(store):
    rows = dict(store["profiles"])
    if store["use_env"]:
        key, model = os.getenv("SUPPLYDESK_DEEPSEEK_KEY"), os.getenv("SUPPLYDESK_DEEPSEEK_MODEL")
        if key and model:
            config = dict(mode="remote", label="DeepSeek", base_url=DEEPSEEK, model=model,
                          api_key=key, source="environment")
            if profile_id(config) not in rows:
                rows["environment"] = config
    return rows


def selected(store):
    config = choices(store).get(store["selected"])
    if not config:
        return {**DEFAULT, "source":"default" if store["use_env"] else "saved"}
    return {**config, "mode": "remote" if store["remote"] else "local"}


def current():
    with lock:
        try:
            return selected(load_store())
        except UnreadableModelCredentials:
            # Preserve the ciphertext until the user explicitly clears it.
            return {**DEFAULT, "recovery_required": True}


def model_scope(config):
    if config["mode"] == "local":
        return "local"
    # The public handle must change when credentials rotate, without exposing
    # a reusable key fingerprint. A service restart invalidates stale forms.
    identity = json.dumps([config["base_url"], config["model"], config["source"], config["api_key"]])
    return hmac.new(_scope_secret, identity.encode(), hashlib.sha256).hexdigest()


def public(config):
    metadata = {field: config[field] for field in ("mode", "label", "base_url", "model", "source")}
    metadata.update(has_key=bool(config["api_key"]), scope_id=model_scope(config))
    if config.get("recovery_required"):
        metadata["recovery_required"] = True
    return metadata


def provider(config):
    if config["mode"] == "local":
        return "local"
    return "deepseek" if urlsplit(config["base_url"]).hostname == "api.deepseek.com" else "remote"


def health_mode():
    try:
        return provider(current())
    except HTTPException:
        return "unavailable"


def save_store(store):
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = FILE.with_suffix(".tmp")
        tmp.write_text(encrypt_text(json.dumps(store, ensure_ascii=False)), encoding="ascii")
        tmp.replace(FILE)
    except OSError:
        raise HTTPException(503, "无法保存模型配置 / Cannot save model settings") from None


def is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def base_url(value):
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
        port = parsed.port
        if (not host or port == 0 or not value.isascii() or any(ord(c) < 33 or ord(c) == 127 for c in value)
                or "\\" in value or parsed.username is not None or parsed.password is not None
                or "?" in value or "#" in value or (parsed.scheme != "https" and not (
                    parsed.scheme == "http" and is_loopback(host)))):
            raise ValueError
        path = parsed.path.rstrip("/").removesuffix("/chat/completions").rstrip("/")
        authority = f"[{host}]" if ":" in host else host
        if port and port != {"http":80, "https":443}[parsed.scheme]:
            authority += f":{port}"
        return f"{parsed.scheme}://{authority}{path}"
    except (ValueError, TypeError):
        raise HTTPException(422, "地址须为 HTTPS 或本机 HTTP，且不带账号、查询参数或片段 / Invalid model base URL") from None


def field(payload, name, fallback, limit):
    raw = payload.get(name, fallback)
    if not isinstance(raw, str) or len(raw) > limit or any(ord(c) < 32 or ord(c) == 127 for c in raw):
        raise HTTPException(422, "无效的模型配置字段 / Invalid model connection field")
    return raw.strip()


def candidate(payload, store):
    old = selected(store)
    url = base_url(field(payload, "base_url", old["base_url"], 2048))
    model = field(payload, "model", old["model"], 200)
    matching = next((cfg for cfg in choices(store).values()
                     if cfg["base_url"] == url and cfg["model"] == model), DEFAULT)
    key = field(payload, "api_key", "", 8192)
    if not key:
        key = matching["api_key"]
    if not model or (key and not key.isascii()) or (not key and not is_loopback(urlsplit(url).hostname)):
        raise HTTPException(422, "请填写模型及该地址的 API 密钥 / Model and an API key for this address are required")
    return dict(mode="remote", base_url=url, model=model, api_key=key,
                label=field(payload, "label", matching["label"] or model, 120), source="saved")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_model(request, timeout):
    return build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=timeout)


def chat(config, messages, max_tokens=700):
    payload = {"model":config["model"], "messages":messages, "max_tokens":max_tokens, "stream":False}
    headers = {"Content-Type":"application/json"}
    if config["api_key"]:
        headers["Authorization"] = "Bearer " + config["api_key"]
    request = Request(config["base_url"] + "/chat/completions", data=json.dumps(payload).encode(), headers=headers)
    try:
        with open_model(request, timeout=30) as response:
            data = response.read(1048577)
        if len(data) > 1048576:
            raise ValueError
        text = json.loads(data)["choices"][0]["message"]["content"]
        if not isinstance(text, str) or not text.strip():
            raise ValueError
        return text
    except HTTPError as exc:
        exc.close()
        raise HTTPException(502, f"模型服务返回 HTTP {exc.code} / Model service returned HTTP {exc.code}") from None
    except (URLError, OSError, TransportError, ValueError, KeyError, IndexError, TypeError, RecursionError):
        raise HTTPException(502, "模型服务未返回有效回复 / No valid response from the model service") from None


async def input_fields(request: WebRequest):
    try:
        payload = await request.json()
    except (ValueError, UnicodeError, RecursionError):
        payload = None
    if not isinstance(payload, dict):
        raise HTTPException(422, "无效 JSON / Invalid JSON object")
    return payload


@router.get("")
def settings():
    return public(current())


@router.put("")
async def update(request: WebRequest):
    payload = await input_fields(request)
    with lock:
        store = load_store()
        if payload.get("mode") == "local":
            store["remote"] = False
        elif payload.get("mode") == "remote":
            config = candidate(payload, store)
            key = profile_id(config)
            store["profiles"][key] = config
            store.update(remote=True, selected=key)
        else:
            raise HTTPException(422, "请选择本地或远程模型 / Select local or remote mode")
        save_store(store)
        return public(selected(store))


@router.delete("")
def clear(unreadable_only: bool = False):
    with lock:
        if unreadable_only:
            try:
                load_store()
            except UnreadableModelCredentials:
                pass
            else:
                raise HTTPException(409, "模型设置已变更，请刷新。 / Model settings changed. Refresh and try again.")
        store = empty_store()
        save_store(store)
        return public(selected(store))


@router.post("/test")
async def test_connection(request: WebRequest):
    payload = await input_fields(request)
    with lock:
        config = candidate(payload, load_store())
    await asyncio.to_thread(chat, config, [{"role":"user", "content":"Reply with OK."}], 64)
    return {"ok":True}


def profile_list(store):
    active = store["selected"] if store["remote"] else None
    rows = choices(store)
    return {"profiles": [{**public(cfg), "id": key, "active": key == active} for key, cfg in rows.items()],
            "active_id": active if active in rows else None}


@router.get("/profiles")
def profiles():
    with lock:
        return profile_list(load_store())


@router.post("/profiles/{key}/activate")
def activate_profile(key: str):
    with lock:
        store = load_store()
        if key not in choices(store):
            raise HTTPException(404, "找不到模型档案 / Unknown model profile")
        store.update(remote=True, selected=key)
        save_store(store)
        return profile_list(store)


@router.delete("/profiles/{key}")
def remove_profile(key: str):
    with lock:
        store = load_store()
        visible = choices(store)
        if key not in visible:
            raise HTTPException(404, "找不到模型档案 / Unknown model profile")
        if key == "environment":
            store["use_env"] = False
        else:
            del store["profiles"][key]
        if key == store["selected"]:
            # The confirmation names the next visible choice. Removing a saved
            # profile can reveal a previously shadowed environment credential.
            replacement = next((other for other in visible if other != key), None)
            store.update(remote=bool(store["remote"] and replacement), selected=replacement)
        save_store(store)
        return profile_list(store)
