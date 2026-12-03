# OpeVision PyInstaller spec (onedir).
# Onedir (not onefile) is used for faster startup and so the runtime ROOT is the
# directory holding OpeVision.exe. Start.cmd / the installer shortcut launches
# OpeVision.exe; `OpeVision.exe serve` runs the FastAPI server in-process.
# Bundled data (web/, backend/prompts/) is resolved at runtime via
# sys._MEIPASS (see backend/runtime.py bundled_path), so this spec does not
# assume datas land next to the exe (they land in _internal/ by default).

a = Analysis(
    ['launch.py'],
    pathex=[SPECPATH],
    binaries=[],
    datas=[('web', 'web'), ('backend/prompts', 'backend/prompts')],
    hiddenimports=[
        'uvicorn',
        'uvicorn.logging',
        'uvicorn.loops.auto',
        'uvicorn.protocols.http.auto',
        'uvicorn.protocols.websockets.auto',
        'fastapi',
        'psycopg',
        'psycopg.rows',
        'psycopg.types.json',
        'scipy',
        'scipy.special',
        'openpyxl',
        'defusedxml',
        'multipart',
        'backend.service',
        'backend.runtime',
        'backend.domain',
        'backend.connections',
        'backend.schema',
        'backend.ai_log',
        'backend.ai_connections',
        'backend.credentials',
        'backend.decision_records',
        'backend.decision_settings',
        'backend.delivery_impact',
        'backend.data_export',
        'backend.market_connection',
        'backend.portable_profile',
        'backend.price_analysis',
        'backend.quote_check',
        'backend.quote_import',
        'backend.quote_versions',
        'backend.receiving_review',
        'backend.source_mapping',
        'backend.stock_control',
        'backend.supplier_analysis',
        'backend.window_brand',
        'backend.window_host',
        'backend.writeback',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    exclude_binaries=True,
    name='OpeVision',
    icon='web/brand/opevision.ico',
    console=True,
    debug=False,
    strip=False,
    upx=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    name='OpeVision',
    strip=False,
    upx=False,
)
