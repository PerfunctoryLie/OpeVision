"""Own the private PostgreSQL cluster used by this single-machine pilot."""
import hashlib
import json
import msvcrt
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

# Frozen (PyInstaller) builds have no source tree: the install directory
# (the exe folder) holds .runtime and node_modules, while PyInstaller-bundled
# data (web/, backend/prompts/) is resolved via sys._MEIPASS (it may live in
# _internal/).
if getattr(sys, "frozen", False):
    ROOT = Path(sys.executable).resolve().parent
else:
    ROOT = Path(__file__).resolve().parents[1]


def bundled_path(*parts):
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS).joinpath(*parts)
    return ROOT.joinpath(*parts)
# No drive-letter requirement: the app runs from any drive. (The old
# E:-only check was removed: Path.resolve() sees through the subst E:
# mapping back to D:, so it tripped CI even when the workspace was on E:.)
DATA = ROOT / ".runtime"
# Taskbar launches may start pythonw directly rather than inheriting Start.cmd.
_temp = DATA / "temp"
_temp.mkdir(parents=True, exist_ok=True)
for _key in ("TEMP", "TMP", "TMPDIR"):
    os.environ[_key] = str(_temp)
tempfile.tempdir = str(_temp)
PGDATA = DATA / "pgdata"
BIN = ROOT / "node_modules" / "@embedded-postgres" / "windows-x64" / "native" / "bin"
PGPORT = int(os.getenv("SUPPLYDESK_PG_PORT", "55432"))
PORT = int(os.getenv("SUPPLYDESK_PORT", "8765"))
URL = f"http://127.0.0.1:{PORT}"
HIDDEN = subprocess.CREATE_NO_WINDOW
DB_NAMES = {kind: "supplydesk_" + kind for kind in ("supply", "sales", "inventory")}


def workspace_path_id(home=DATA):
    return hashlib.sha256(str(home).casefold().encode()).hexdigest()[:20]


def instance_id(home=DATA, *, create=False):
    path = home / "instance-id"
    if create and not path.exists():
        home.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=home, prefix="instance-", suffix=".tmp", delete=False) as handle:
            candidate = Path(handle.name)
            handle.write(secrets.token_hex(10).encode("ascii"))
        try:
            # On Windows rename publishes the complete file only if no other
            # process has already created the workspace's identity.
            try:
                candidate.rename(path)
            except FileExistsError:
                pass
        finally:
            candidate.unlink(missing_ok=True)
    value = path.read_text(encoding="ascii")
    if not re.fullmatch(r"[a-f0-9]{20}", value):
        raise RuntimeError("Invalid workspace instance-id. Restore it from this workspace's backup.")
    return value


class WorkspaceBusy(RuntimeError):
    pass


@contextmanager
def file_lock(name):
    DATA.mkdir(parents=True, exist_ok=True)
    with (DATA / name).open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise WorkspaceBusy("Another OpeVision process holds " + name) from exc
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def service_lock():
    return file_lock("server.lock")


def load_config():
    path = DATA / "local-secrets.json"
    if not path.exists():
        if (PGDATA / "PG_VERSION").exists():
            raise RuntimeError("The local secrets file is missing. Restore it together with the cluster.")
        credentials = {role: secrets.token_urlsafe(32) for role in ("admin", "app", "reader", "control")}
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(credentials), encoding="utf-8")
        tmp.replace(path)
    return json.loads(path.read_text(encoding="utf-8"))


def conninfo(role, name, config):
    return make_conninfo(host="127.0.0.1", port=PGPORT, dbname=name, user="supplydesk_" + role,
                         password=config[role], connect_timeout=3, client_encoding="utf8")


def pg_tool(name, *args, check=True):
    return subprocess.run([str(BIN / (name + ".exe")), *map(str, args)],
                          check=check, creationflags=HIDDEN)


@contextmanager
def initdb_share():
    share = BIN.parent / "share"
    if str(share).isascii():
        yield share
        return

    tempdir = tempfile.TemporaryDirectory(prefix="opevision-initdb-")
    staging = Path(tempdir.name)
    if str(staging).isascii():
        try:
            shutil.copytree(share, staging, dirs_exist_ok=True)
            yield staging
        finally:
            tempdir.cleanup()
        return

    tempdir.cleanup()

    # %TEMP% already points inside the install directory, so on a non-ASCII
    # install path it is non-ASCII too. Fall back to %SystemRoot%\Temp
    # (always C:\Windows\Temp, pure ASCII) and delete it afterwards.
    system_temp = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "Temp"
    fallback = system_temp / f"opevision-initdb-{secrets.token_hex(8)}"
    fallback.mkdir()
    try:
        staging = fallback
        if not str(staging).isascii():
            raise RuntimeError(
                "首次启动请将 TEMP 指向可写的纯英文路径，或将程序解压到纯英文路径。 / "
                "First launch requires an ASCII application path or an ASCII TEMP folder."
            )
        shutil.copytree(share, staging, dirs_exist_ok=True)
        yield staging
    finally:
        shutil.rmtree(fallback, ignore_errors=True)


def prepare_cluster(config):
    if not (PGDATA / "PG_VERSION").exists():
        pwfile = DATA / "init-password.tmp"
        try:
            pwfile.write_text(config["admin"] + "\n", encoding="ascii")
            with initdb_share() as share:
                pg_tool("initdb", "-D", PGDATA, "-L", share, "-U", "supplydesk_admin", "--pwfile", pwfile,
                        "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C")
        finally:
            pwfile.unlink(missing_ok=True)
    if pg_tool("pg_ctl", "status", "-D", PGDATA, check=False).returncode != 0:
        pg_tool("pg_ctl", "start", "-w", "-t", "45", "-D", PGDATA, "-l", DATA / "postgres.log",
                "-o", f"-h 127.0.0.1 -p {PGPORT}")


def cluster_directory(db):
    # psycopg decodes current_setting('data_directory') to str via
    # client_encoding=utf8, so no ANSI code page / textsend / mbcs handling.
    path = db.execute("SELECT current_setting('data_directory')").fetchone()[0]
    return Path(path).resolve()


def provision(config):
    with psycopg.connect(conninfo("admin", "postgres", config), autocommit=True) as db:
        if cluster_directory(db) != PGDATA:
            raise RuntimeError("Configured PostgreSQL port belongs to a different cluster.")
        for role in ("app", "reader"):
            name = "supplydesk_" + role
            if not db.execute("SELECT 1 FROM pg_roles WHERE rolname=%s", (name,)).fetchone():
                db.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
                    sql.Identifier(name), sql.Literal(config[role])))
        db.execute("GRANT pg_read_all_data TO supplydesk_reader")
        for name in DB_NAMES.values():
            if not db.execute("SELECT 1 FROM pg_database WHERE datname=%s", (name,)).fetchone():
                db.execute(sql.SQL("CREATE DATABASE {} OWNER supplydesk_app").format(sql.Identifier(name)))


def shutdown_cluster():
    if (PGDATA / "PG_VERSION").exists() and pg_tool("pg_ctl", "status", "-D", PGDATA, check=False).returncode == 0:
        pg_tool("pg_ctl", "stop", "-D", PGDATA, "-m", "fast", "-w", "-t", "45")

