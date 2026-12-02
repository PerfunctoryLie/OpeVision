"""Identify and resize the Edge app window for a signed Supply Desk launch."""
import ctypes
from ctypes import wintypes
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import hmac
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

from .runtime import DATA, URL

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")
shell32 = ctypes.WinDLL("shell32")
EnumWindowProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
SWP_NOZORDER = 0x0004
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010


class MonitorInfo(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("bounds", wintypes.RECT),
                ("work", wintypes.RECT), ("flags", wintypes.DWORD)]


class UnicodeString(ctypes.Structure):
    _fields_ = [("length", wintypes.USHORT), ("capacity", wintypes.USHORT),
                ("buffer", ctypes.c_void_p)]


def bind(library, name, result, *arguments):
    function = getattr(library, name)
    function.restype, function.argtypes = result, arguments
    return function


H, B, D, I = wintypes.HANDLE, wintypes.BOOL, wintypes.DWORD, ctypes.c_int
open_process = bind(kernel32, "OpenProcess", H, D, B, D)
close_handle = bind(kernel32, "CloseHandle", B, H)
query_image = bind(kernel32, "QueryFullProcessImageNameW", B, H, D, wintypes.LPWSTR, ctypes.POINTER(D))
query_process = bind(ntdll, "NtQueryInformationProcess", ctypes.c_long, H, I, ctypes.c_void_p, D, ctypes.POINTER(D))
parse_command_line = bind(shell32, "CommandLineToArgvW", ctypes.POINTER(wintypes.LPWSTR), wintypes.LPCWSTR, ctypes.POINTER(I))
local_free = bind(kernel32, "LocalFree", H, H)
enum_windows = bind(user32, "EnumWindows", B, EnumWindowProc, wintypes.LPARAM)
get_title = bind(user32, "GetWindowTextW", I, H, wintypes.LPWSTR, I)
get_property = bind(user32, "GetPropW", H, H, wintypes.LPCWSTR)
set_property = bind(user32, "SetPropW", B, H, wintypes.LPCWSTR, H)
get_class = bind(user32, "GetClassNameW", I, H, wintypes.LPWSTR, I)
get_pid = bind(user32, "GetWindowThreadProcessId", D, H, ctypes.POINTER(D))
is_visible = bind(user32, "IsWindowVisible", B, H)
is_maximized = bind(user32, "IsZoomed", B, H)
is_minimized = bind(user32, "IsIconic", B, H)
show_window = bind(user32, "ShowWindow", B, H, I)
get_rectangle = bind(user32, "GetWindowRect", B, H, ctypes.POINTER(wintypes.RECT))
set_position = bind(user32, "SetWindowPos", B, H, H, I, I, I, I, wintypes.UINT)
get_monitor = bind(user32, "MonitorFromWindow", H, H, D)
get_monitor_info = bind(user32, "GetMonitorInfoW", B, H, ctypes.POINTER(MonitorInfo))
set_thread_dpi = bind(user32, "SetThreadDpiAwarenessContext", H, H)
dpi_for_window = bind(user32, "GetDpiForWindow", wintypes.UINT, H)
system_parameters = bind(user32, "SystemParametersInfoW", B, wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT)


def proof(control, nonce):
    return hmac.new(control.encode(), ("desktop:" + nonce).encode(), hashlib.sha256).hexdigest()


def initial_size(width, height, scale):
    # Keep the 900 px workspace and the existing launch position. The chat uses
    # up to two thirds of the available space on the right.
    reserve = min(round(420 * scale), max(0, width - round(900 * scale)))
    return min(round(1440 * scale), width - reserve), min(round(960 * scale), height)


def launch_args(control):
    nonce = secrets.token_hex(12)
    rect = wintypes.RECT()
    arguments = []
    if system_parameters(48, 0, ctypes.byref(rect), 0):  # SPI_GETWORKAREA in launcher coordinates
        width, height = initial_size(rect.right - rect.left, rect.bottom - rect.top, 1)
        arguments = [f"--window-position={rect.left},{rect.top}", f"--window-size={width},{height}"]
    return nonce + "." + proof(control, nonce), arguments


def launch_client(control):
    for key in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        directory = os.environ.get(key)
        if directory:
            edge = Path(directory) / "Microsoft/Edge/Application/msedge.exe"
            if edge.is_file():
                token, geometry = launch_args(control)
                subprocess.Popen([str(edge), "--app=" + URL + "/#desktop=" + token,
                                  *geometry, "--no-first-run", "--no-default-browser-check",
                                  "--user-data-dir=" + str(DATA / "edge-e")],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return True
    return False


def is_client_process(pid):
    # A shared Edge process may own multiple windows. Match both its private
    # profile and the per-launch title marker before touching an HWND.
    process = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not process:
        return False
    try:
        image = ctypes.create_unicode_buffer(32768)
        size = D(len(image))
        if not query_image(process, 0, image, ctypes.byref(size)) or Path(image.value).name.lower() != "msedge.exe":
            return False
        size = D()
        query_process(process, 60, None, 0, ctypes.byref(size))  # ProcessCommandLineInformation
        if not 0 < size.value <= 1048576:
            return False
        buffer = ctypes.create_string_buffer(size.value)
        if query_process(process, 60, buffer, size, ctypes.byref(size)) != 0:
            return False
        command = UnicodeString.from_buffer(buffer)
        count = I()
        argv = parse_command_line(ctypes.wstring_at(command.buffer, command.length // 2), ctypes.byref(count))
        if not argv:
            return False
        try:
            prefix = "--user-data-dir="
            return any(arg.startswith(prefix) and Path(arg[len(prefix):]).resolve() == DATA / "edge-e"
                       for arg in argv[:count.value])
        finally:
            local_free(ctypes.cast(argv, H))
    finally:
        close_handle(process)


def find_window(nonce):
    matches = []
    marker = "[SD:" + nonce + "]"
    property_name = "SupplyDesk.Desktop." + nonce

    @EnumWindowProc
    def visit(hwnd, _):
        title = ctypes.create_unicode_buffer(512)
        get_title(hwnd, title, len(title))
        if (marker in title.value or get_property(hwnd, property_name)) and is_visible(hwnd):
            classname = ctypes.create_unicode_buffer(128)
            get_class(hwnd, classname, len(classname))
            pid = D()
            get_pid(hwnd, ctypes.byref(pid))
            if classname.value == "Chrome_WidgetWin_1" and is_client_process(pid.value):
                matches.append(hwnd)
        return True

    enum_windows(visit, 0)
    return matches[0] if len(matches) == 1 else None


@contextmanager
def physical_coordinates():
    # Match physical window rectangles and monitor work areas to CSS pixels via
    # the DPR reported by this specific page (which also accounts for zoom).
    previous = set_thread_dpi(-4)  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    try:
        yield
    finally:
        if previous:
            set_thread_dpi(previous)


def bounds(hwnd):
    rect = wintypes.RECT()
    if not get_rectangle(hwnd, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    return rect.left, rect.top, rect.right, rect.bottom


def work_area(hwnd):
    info = MonitorInfo()
    info.size = ctypes.sizeof(info)
    if not get_monitor_info(get_monitor(hwnd, 2), ctypes.byref(info)):  # MONITOR_DEFAULTTONEAREST
        raise ctypes.WinError(ctypes.get_last_error())
    return info.work


def place_new_client(hwnd):
    # Edge may reuse its process and disregard command-line sizing. Position
    # this new window inside its first collapsed request, before any expansion.
    if is_maximized(hwnd):
        show_window(hwnd, 9)  # SW_RESTORE
    area = work_area(hwnd)
    width, height = initial_size(area.right - area.left, area.bottom - area.top,
                                 (dpi_for_window(hwnd) or 96) / 96)
    set_position(hwnd, None, area.left, area.top, width, height, SWP_NOZORDER | SWP_NOACTIVATE)


@dataclass
class Expansion:
    hwnd: int
    original_width: int
    expanded_width: int
    status: str


class WindowHost:
    def __init__(self, control):
        self.control = control
        self.opened = {}
        self.lock = threading.Lock()
        self.branding = set()

    def brand_window(self, hwnd, nonce, page_start):
        from . import window_brand
        if not window_brand.ICON.is_file():
            return
        owner_changed = get_property(hwnd, "SupplyDesk.IconOwner") != os.getpid()
        if owner_changed and window_brand.set_taskbar_properties(hwnd):
            set_property(hwnd, "SupplyDesk.IconOwner", os.getpid())
        window_brand.refresh_icons(hwnd)
        if not (page_start or owner_changed) or hwnd in self.branding:
            return
        self.branding.add(hwnd)

        def after_navigation():
            # Edge resets both WM_SETICON values asynchronously as the favicon
            # arrives. Reconcile during startup only, and stop if the HWND closes.
            try:
                for delay in (.25, .75, 1.5, 3):
                    time.sleep(delay)
                    if not get_property(hwnd, "SupplyDesk.Desktop." + nonce):
                        break
                    window_brand.refresh_icons(hwnd)
            finally:
                with self.lock:
                    self.branding.discard(hwnd)

        threading.Thread(target=after_navigation, daemon=True).start()

    def resize(self, token, open_chat, extra_css_px, dpr):
        nonce, _, signature = token.partition(".")
        if (not re.fullmatch("[a-f0-9]{24}", nonce) or not re.fullmatch("[a-f0-9]{64}", signature)
                or not hmac.compare_digest(proof(self.control, nonce), signature)):
            return {"status": "forbidden", "added_css_px": 0}
        with self.lock, physical_coordinates():
            hwnd = find_window(nonce)
            # Blink's title update can reach the Win32 top-level window just
            # after the first page request. Allow that update to arrive.
            if not hwnd and not open_chat:
                deadline = time.monotonic() + 1.5
                while not hwnd and time.monotonic() < deadline:
                    time.sleep(.06)
                    hwnd = find_window(nonce)
            if not hwnd:
                self.opened.pop(nonce, None)
                return {"status": "unavailable", "added_css_px": 0}
            property_name = "SupplyDesk.Desktop." + nonce
            bound = bool(get_property(hwnd, property_name))
            if not bound:
                bound = bool(set_property(hwnd, property_name, 1))
                if bound and not open_chat and not is_minimized(hwnd) and nonce not in self.opened:
                    place_new_client(hwnd)
            if bound:
                self.brand_window(hwnd, nonce, not open_chat and nonce not in self.opened)
            def result(status, gain=0):
                return {"status": status, "added_css_px": gain, "bound": bound}

            if is_minimized(hwnd):
                return result("unavailable")
            if is_maximized(hwnd):
                self.opened.pop(nonce, None)
                return result("maximized")
            left, top, right, bottom = bounds(hwnd)
            width = right - left
            old = self.opened.get(nonce)
            if old and (old.hwnd != hwnd or old.expanded_width != width):
                self.opened.pop(nonce, None)
                return result("manual_resize")
            if old and open_chat:
                return result(old.status, (width - old.original_width) / dpr)
            if not old and not open_chat:
                return result("closed")

            if open_chat:
                requested = round(extra_css_px * dpr)
                available = max(0, work_area(hwnd).right - right)
                delta = min(requested, round(available * 2 / 3))
                if delta <= 0:
                    return result("no_space")
                target = width + delta
            else:
                target = old.original_width
            if not set_position(hwnd, None, 0, 0, target, bottom - top,
                                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE):
                return result("unavailable")

            actual_left, _, actual_right, _ = bounds(hwnd)
            actual_width = actual_right - actual_left
            if open_chat:
                gain = max(0, actual_width - width)
                status = "expanded" if gain >= requested - 1 else "limited"
                self.opened[nonce] = Expansion(hwnd, width, actual_width, status)
                return result(status, gain / dpr)
            self.opened.pop(nonce, None)
            return result("closed")
