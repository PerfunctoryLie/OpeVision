"""Test the launcher's workspace and version handshake without starting a Windows process."""
import sys
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import launch
from backend import BUILD_VERSION


def check():
    for version,where,expected in [(BUILD_VERSION,"here",[]),("0.3.1","here",["stop","spawn"]),
                                   (None,"here",["stop","spawn"]),("0.3.1","elsewhere",[])]:
        calls=[]
        info={"workspace":where,"instance":"same-id"}
        if version:info["version"]=version
        with TemporaryDirectory() as folder,ExitStack() as stack:
            def override(obj,field,value,**kwargs):
                stack.enter_context(patch.object(obj,field,value,**kwargs))
            override(launch,"DATA",Path(folder))
            override(launch,"workspace_path_id",lambda *_:"here")
            override(launch,"instance_id",lambda **_:"same-id")
            override(launch,"health_info",lambda:info)
            override(launch,"stop_service",lambda:calls.append("stop"))
            override(launch.subprocess,"CREATE_NEW_PROCESS_GROUP",0,create=True)
            override(launch.subprocess,"Popen",lambda *a,**kw:calls.append("spawn") or Mock())
            assert launch.alive()==(where=="here" and version==BUILD_VERSION)
            assert launch.alive(allow_legacy=True)==(where=="here")
            override(launch,"alive",lambda:True)
            try:launch.start_service()
            except SystemExit:
                assert where=="elsewhere"
            else:assert where=="here"
            assert calls==expected,(version,where,calls)
    print("PASS launcher for current, older, unversioned and other workspaces")


if __name__=="__main__":
    check()
