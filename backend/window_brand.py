"""Windows presentation properties for the signed OpeVision app window."""
import ctypes
from ctypes import wintypes
from functools import lru_cache
from pathlib import Path
import subprocess
import sys
from uuid import UUID

from .runtime import ROOT, bundled_path, instance_id

ICON = bundled_path("web", "brand", "opevision.ico")

IID_PROPERTY_STORE = (ctypes.c_byte * 16).from_buffer_copy(UUID("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99").bytes_le)
APP_MODEL_GUID = UUID("9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3").bytes_le


class PropertyKey(ctypes.Structure):
    _fields_ = [("format", ctypes.c_byte * 16), ("id", wintypes.DWORD)]


class VariantData(ctypes.Union):
    _fields_ = [("string", wintypes.LPWSTR), ("storage", ctypes.c_void_p * 2)]


class PropVariant(ctypes.Structure):
    _fields_ = [("type", wintypes.WORD), ("reserved", wintypes.WORD * 3), ("value", VariantData)]


def bind(library, name, restype, *arguments):
    method = getattr(library, name)
    method.restype = restype
    method.argtypes = arguments
    return method


user = ctypes.WinDLL("user32")
ole = ctypes.WinDLL("ole32")
shell = ctypes.WinDLL("shell32")
handle = wintypes.HANDLE
hresult = ctypes.c_long
initialize = bind(ole, "CoInitializeEx", hresult, ctypes.c_void_p, wintypes.DWORD)
uninitialize = bind(ole, "CoUninitialize", None)
window_store = bind(shell, "SHGetPropertyStoreForWindow", hresult, handle, ctypes.c_void_p, ctypes.POINTER(handle))
get_dpi = bind(user, "GetDpiForWindow", wintypes.UINT, handle)
get_size = bind(user, "GetSystemMetricsForDpi", ctypes.c_int, ctypes.c_int, wintypes.UINT)
load_image = bind(user, "LoadImageW", handle, handle, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT)
send_message = bind(user, "SendMessageTimeoutW", wintypes.LPARAM, handle, wintypes.UINT, wintypes.WPARAM,
                    wintypes.LPARAM, wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t))


def com_method(interface, index, result, *arguments):
    methods = ctypes.cast(interface, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(result, handle, *arguments)(methods[index])


@lru_cache(maxsize=None)
def icon_handle(size):
    # The icons must outlive every window using them. Reuse one per system size.
    return load_image(None, str(ICON), 1, size, size, 0x0010)  # IMAGE_ICON, LR_LOADFROMFILE


def set_taskbar_properties(hwnd):
    # SHGetPropertyStoreForWindow returns IPropertyStore. Give the Shell the
    # relaunch details before the AppUserModelID triggers its taskbar refresh.
    status = initialize(None, 2)
    if status < 0 and status != -2147417850:  # RPC_E_CHANGED_MODE: COM already initialized
        return False
    store = handle()
    try:
        if window_store(hwnd, ctypes.byref(IID_PROPERTY_STORE), ctypes.byref(store)) < 0:
            return False
        set_value = com_method(store, 6, hresult, ctypes.POINTER(PropertyKey), ctypes.POINTER(PropVariant))
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        command = subprocess.list2cmdline([str(pythonw), str(ROOT / "launch.py"), "start"])
        properties = [(2, command), (3, str(ICON) + ",0"), (4, "OpeVision"), (5, "OpeVision.Workspace." + instance_id())]
        for prop_id, text in properties:
            key = PropertyKey((ctypes.c_byte * 16).from_buffer_copy(APP_MODEL_GUID), prop_id)
            value = PropVariant()
            value.type = 31  # VT_LPWSTR; SetValue copies the string.
            value.value.string = text
            if set_value(store, ctypes.byref(key), ctypes.byref(value)) < 0:
                return False
        return com_method(store, 7, hresult)(store) >= 0  # IPropertyStore::Commit
    finally:
        if store:
            com_method(store, 2, wintypes.ULONG)(store)  # IUnknown::Release
        if status >= 0:
            uninitialize()


def refresh_icons(hwnd):
    if not ICON.is_file():
        return False
    dpi = get_dpi(hwnd) or 96
    ok = True
    for kind, metric in ((0, 49), (1, 11)):  # ICON_SMALL/ICON_BIG; SM_CXSMICON/SM_CXICON
        image = icon_handle(get_size(metric, dpi))
        current = ctypes.c_size_t()
        if not image or not send_message(hwnd, 0x007F, kind, 0, 2, 300, ctypes.byref(current)):
            ok = False
        elif current.value != image and not send_message(hwnd, 0x0080, kind, image, 2, 300, ctypes.byref(current)):
            ok = False
    return ok
