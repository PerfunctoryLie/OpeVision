"""Protect locally saved credentials with Windows DPAPI for the current user."""
import base64
import ctypes
from ctypes import wintypes


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


_crypt = ctypes.WinDLL("crypt32", use_last_error=True)
_free = ctypes.WinDLL("kernel32", use_last_error=True).LocalFree
_free.argtypes = [ctypes.c_void_p]
_free.restype = ctypes.c_void_p
for _name in ("CryptProtectData", "CryptUnprotectData"):
    _operation = getattr(_crypt, _name)
    _operation.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p,
                           ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
    _operation.restype = wintypes.BOOL


def _transform(operation, data):
    buffer = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.cast(buffer, ctypes.c_void_p))
    result = Blob()
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise OSError("Windows could not protect or open this credential for the current user")
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.memset(result.data, 0, result.size)
        _free(result.data)


def encrypt_text(value: str) -> str:
    return base64.b64encode(_transform(_crypt.CryptProtectData, value.encode("utf-8"))).decode("ascii")


def decrypt_text(value: str) -> str:
    return _transform(_crypt.CryptUnprotectData, base64.b64decode(value, validate=True)).decode("utf-8")
