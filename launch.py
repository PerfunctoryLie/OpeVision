"""Start, stop or inspect the local Windows pilot without a system service."""
import argparse
import json
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager
from http.client import HTTPException as TransportError
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

from backend import BUILD_VERSION
from backend.runtime import (DATA, HIDDEN, ROOT, URL, WorkspaceBusy, file_lock, instance_id, load_config,
                             prepare_cluster, provision, service_lock, shutdown_cluster, workspace_path_id)

local_http = build_opener(ProxyHandler({}))
START_TIMEOUT = 90
STOP_TIMEOUT = 60


def health_info():
    try:
        with local_http.open(URL + "/api/health", timeout=1) as response:
            info = json.load(response)
        if isinstance(info, dict) and info.get("application") == "supply-desk":
            return info
    except (OSError, URLError, TransportError, ValueError):
        pass


def same_workspace(info, *, allow_legacy=False):
    if not info:
        return False
    location = workspace_path_id(DATA)
    try:
        if "workspace" not in info:
            if not allow_legacy:
                return False
            if info.get("instance") == location:
                return (DATA / "local-secrets.json").is_file()
            # Older releases have only the persistent ID. A restored copy
            # shares that ID, but only the original service owns its lock.
            if info.get("instance") != instance_id(create=False) or not (DATA / "server.lock").is_file():
                return False
            try:
                with service_lock():
                    return False
            except WorkspaceBusy:
                return True
        if info["workspace"] != location:
            return False
        return info.get("instance") == instance_id(create=False)
    except (OSError, ValueError):
        return False


def alive(*, allow_legacy=False):
    info=health_info()
    return same_workspace(info, allow_legacy=allow_legacy) and (allow_legacy or info.get("version")==BUILD_VERSION)


def serve():
    with service_lock():
        instance_id(create=True)
        config = load_config()
        prepare_cluster(config)
        try:
            provision(config)
            from backend.service import run_service
            run_service(config)
        finally:
            shutdown_cluster()


def open_client():
    from backend.window_host import launch_client
    if not launch_client(load_config()["control"]):
        raise SystemExit("Microsoft Edge was not found. The dedicated E-drive profile requires Edge.")


def stop_service():
    if not DATA.exists():
        return
    sent = False
    deadline = time.monotonic() + START_TIMEOUT + STOP_TIMEOUT
    while time.monotonic() < deadline:
        try:
            with service_lock():
                # The HTTP process can exit before it gets to stop its private cluster.
                shutdown_cluster()
                return
        except WorkspaceBusy:
            pass  # The service is still starting, running or shutting down.
        if not sent and alive(allow_legacy=True):
            req = Request(URL + "/api/_stop", method="POST", data=b"{}", headers={
                "Content-Type": "application/json", "X-Local-Control": load_config()["control"]})
            with local_http.open(req, timeout=5) as response:
                response.read()
            sent = True
        time.sleep(.25)
    raise SystemExit("Shutdown still pending. Inspect " + str(DATA / "service.log"))


@contextmanager
def command_lock():
    # A second Start joins the first startup. A Stop waits for the starter
    # to register the background process before checking whether it is offline.
    deadline = time.monotonic() + START_TIMEOUT + STOP_TIMEOUT
    with ExitStack() as stack:
        while True:
            try:
                stack.enter_context(file_lock("command.lock"))
                break
            except WorkspaceBusy:
                if time.monotonic() >= deadline:
                    raise SystemExit("Another startup or shutdown is still pending.")
                time.sleep(.2)
        yield


def start_service():
    info = health_info()
    if same_workspace(info) and info.get("version")==BUILD_VERSION:
        return
    if info:
        if not same_workspace(info, allow_legacy=True):
            raise SystemExit("Another OpeVision workspace is using " + URL + ". Stop it or choose another port.")
        # Upgrade an older service via its protected stop route.
        stop_service()
    DATA.mkdir(parents=True, exist_ok=True)
    logfile = DATA / "service.log"
    with logfile.open("ab") as log:
        # Frozen executable: sys.executable is the app exe; no launch.py exists.
        if getattr(sys, "frozen", False):
            child_cmd = [sys.executable, "serve"]
        else:
            child_cmd = [sys.executable, "-X", "utf8", "-u", str(ROOT / "launch.py"), "serve"]
        process = subprocess.Popen(child_cmd,
                                   cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                   creationflags=HIDDEN | subprocess.CREATE_NEW_PROCESS_GROUP)
    deadline = time.monotonic() + START_TIMEOUT
    while time.monotonic() < deadline:
        if alive():
            return
        if process.poll() is not None:
            try:
                with service_lock():
                    raise SystemExit("OpeVision could not start. Inspect " + str(logfile))
            except WorkspaceBusy:
                pass  # A concurrently started service is still initializing.
        time.sleep(.5)
    raise SystemExit("Startup timed out. Inspect " + str(logfile))


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("action", choices=("start", "serve", "stop", "status"), default="start", nargs="?")
    cli.add_argument("--no-browser", action="store_true")
    args = cli.parse_args()
    if args.action == "serve":
        serve()
        return 0
    if args.action == "status":
        running = alive(allow_legacy=True)
        print(("OpeVision is running at " + URL) if running else "OpeVision HTTP service is offline.")
        return 0 if running else 1
    if args.action == "stop":
        if DATA.exists():
            with command_lock():
                stop_service()
        print("OpeVision is offline.")
        return 0
    with command_lock():
        from backend.portable_profile import prepare_profile
        prepare_profile(DATA)
        start_service()
    print(URL)
    if not args.no_browser:
        open_client()
    return 0


if __name__ == "__main__":
    sys.exit(main())

