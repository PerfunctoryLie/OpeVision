# OpeVision 工作日志

每项 bug 一条：现象、原因、改了哪些文件、测试结果。修之前先有验收清单
（`docs/acceptance-tests.md`），每项修复都要对应清单上的期望值。

约定：状态分 `待复现 / 已复现 / 修复中 / 已修复（待 CI） / 已验证`。
Windows-only 的验证统一走 GitHub Actions（`.github/workflows/windows-build.yml`），
Linux 本机跑不了应用与数据库测试。

---

## B-01 — 应用拒绝在非 E 盘启动

- **现象**：解压到非 E 盘（如 `D:\OpeVision`）后启动即报错
  `Extract this E-drive test build to E: before starting it.`
- **原因**：`backend/runtime.py` 第 19–20 行 import 时即检查
  `ROOT.drive.upper() != "E:"`，不是 E 盘直接抛错。
- **状态**：待复现（Phase 5 打包阶段修；今晚先不改定位相关的启动逻辑）。
  临时绕过：CI 里用 `subst E:` 映射（见 workflow 注释）。
- **改动**：无。
- **测试结果**：无。

## B-02 — 中文安装路径首次启动报错

- **现象**：安装路径含中文时首次启动报错，要求纯英文路径或纯英文 TEMP。
- **原因**：`backend/runtime.py` 的 `initdb_share()`：Postgres 的 initdb 会把
  share 路径以窄字符写入，`TEMP` 又被重定向进 `.runtime/temp`，所以非 ASCII
  安装路径在首次 `initdb` 时失败。
- **状态**：待复现（Phase 5 修）。
- **改动**：无。
- **测试结果**：无。

## B-03 — 首次启动需联网下载依赖

- **现象**：首次启动 `Start.cmd` 要现场 `pip install -r requirements.txt`
  与 `npm ci`，无网或无 Python/Node 的机器跑不起来。
- **原因**：打包版未预装依赖；见 `Start.cmd` 与检查笔记。
- **状态**：待处理（Phase 5 打包阶段：预装依赖进安装包）。
- **改动**：无。
- **测试结果**：无。

## B-04 — GitHub App 集成无权创建仓库

- **现象**：2026-12-02 18:00 调用 `create_repository`（OpeVision，公开）
  获批后返回 `403 Resource not accessible by integration`。
- **原因**：Muse 的 GitHub App 集成只能访问已选仓库，无权新建仓库。
  不是批准问题，重试无用。
- **处理**：需 Daniel 在 github.com 手动建空公开仓库 `OpeVision`
  （PerfunctoryLie 名下），建好后由 Muse 推送本地已备好的基线提交。
- **状态**：待 Daniel 操作。
- **改动**：无（本地仓库已就绪：`git log` 基线提交 `7a77f33`，93 个文件）。

---

## 修复记录（Phase 2，按时间倒序追加）

## B-05 — 导入翻转：pack 报价导入后变 unit 口径，pack_size 残留（C54）

- **现象**：旧 pack 版（包 10 件、包价 100）导入一份不带“计价单位”列的新价 90 后，
  新版快照同时有 `price_basis="unit"` 与 `pack_size=10`：目录价变成 90.00 而不是 9.00
  （差 10 倍），25 件还会误判 `not_whole_pack`。
- **原因**：`backend/quote_import.py` 的 `analyze_upload` 在缺列时把 `price_basis`
  默认成 `"unit"`，但 `pack_size` 从旧版继承；`Terms` 校验允许 unit 口径带 pack_size；
  `quote_check.resolve` 见到 pack_size 就执行整包校验。2026-12-02 晚计算点调查发现，
  我（Muse）亲读代码确认，桩测试在原始代码上复现（3/6 通过，case 1/2/6 失败）。
- **改动**（DeepSeek v4-pro 写，Muse 审）：
  `backend/quote_import.py`：缺列/空白列时继承旧 `price_basis`（无旧版才默认 unit）；
  元数据循环跳过 `price_basis`；继承证据循环覆盖 `price_basis`；显式 pack→unit
  且未供 pack_size 时清除 pack_size（供了则保留）；无旧版时证据 fallback 改用解析后的值。
- **测试结果**：新增 `tests/test_import_basis.py`（真实 `analyze_upload` + 桩 DB），
  修复后 6/6 通过，原始代码 3/6（同一测试）。`python -m py_compile` 通过。
  完整数据库回归（`tests/run_database.py`）需 Windows CI，待仓库建好后跑。
- **状态**：已修复（待 CI）。

## B-06 — 默认语言改英文 + 版本号 0.0.1

- **现象**：首次打开默认中文；构建版本号仍是 0.3.2。
- **原因**：`web/app.js:19` 写死 `lang:'zh'`，`:29` 只在存了 `'en'` 时切英文；
  `backend/__init__.py` 的 `BUILD_VERSION` 未改。
- **改动**（DeepSeek flash 写，Muse 审）：`app.js:19` 默认 `'en'`，`:29` 改为只在存了
  `'zh'` 时切中文；`web/index.html` 的 `<html lang>` 与 `<title>` 改英文；
  `BUILD_VERSION = "0.0.1"`（`package.json`/`package-lock.json` 已是 0.0.1）。
- **测试结果**：`node --test tests/planning.mjs` 9/9 通过；浏览器首屏验证待 Daniel
  或 CI 后补（需清 localStorage 后打开）。
- **状态**：已修复（待浏览器验证）。

## B-07 — PERT 报错、卫星版权、分项默认名走 t()（中英一致）

- **现象**：英文界面下 11 处中英双语字面量原样显示（i18n 调查 C 类）。
- **原因**：`pert()` 是不接 `t` 的纯函数，报错写死双语字符串；香港卫星源的
  `attributionHtml` 是静态模板；`decision-sourcing.js` 的分项默认名是双语字面量。
- **改动**（DeepSeek flash 写，Muse 审）：
  `web/decision-operations.js`：`pert(tasks,z,translate)`，默认仍返回原文双语串
  （测试与旧调用方无感），`mountOperations` 传入 `t`；
  `web/satellite-sources.js` + `web/satellite-view.js`：香港源 `attributionHtml`
  改为按 `lang` 返回的函数，调用方兼容函数/字符串两种形态；
  `web/decision-sourcing.js`：默认名走 `t()`，并对已保存的 5 个旧双语值做迁移映射。
- **测试结果**：`node --test tests/planning.mjs` 9/9 通过；卫星版权实测
  `attributionHtml('en')` → "Imagery credits"、`('zh')` → "影像版权"。
  演示数据 5 条（`price-analysis.js` 模拟供应商名）留待 Phase 3。
- **状态**：已修复（待浏览器验证）。

## B-08 — 货款 Decimal(float) 与补货 Math.ceil 浮点边界（C03、C65、C68）

- **现象**：`quote_check.resolve` 用 `Decimal(单价)`，单价为 JSON 浮点时会有二进制噪声；
  补货需求与安全库存的 `Math.ceil` 在真值恰为整数时可能因浮点多算 1 件（再放大成多一包）。
- **原因**：`Decimal(float)` 不取 `str()` 中转；`Math.ceil` 直接吃 float。
- **改动**（DeepSeek flash 写，Muse 审）：`Decimal(tier["unit_price"])` →
  `Decimal(str(tier["unit_price"]))`；两处 `Math.ceil(x)` → `Math.max(0,Math.ceil(x-1e-9))`。
- **测试结果**：`python -m py_compile` 通过；`node --test tests/planning.mjs` 9/9 通过；
  边界手算：204.00000000000003→204、204.5→205、0→0（非 -0）、203.99999999999997→204。
- **状态**：已修复（待 CI）。

## B-09 — DeepSeek flash 长提示词只出 reasoning、零正文（工具教训）

- **现象**：2026-12-02 晚两次让 flash 按“严格 unified diff 格式”出 5 处修复，
  两次都在 max_tokens 内耗尽（6000、16000 tokens 全是 reasoning），正文为空、
  `finish_reason=length`。另一次 C54 长提示词同样失败。
- **原因**：flash 会在 reasoning 里反复核对 diff hunk 行号，迟迟不输出正文。
  不是余额/限流问题。改短提示词、只让它出“新行/新代码块”后全部一次成功。
- **处理**：今后 flash 只接小而具体的单点任务（出新行或新代码块，不出 unified diff）；
  复杂多处改动走 deepseek-v4-pro（C54 一次成功）。已浪费约 ¥0.12（见运行日志）。
- **状态**：已记录，不再重复踩。

## B-10 — 逾期在途采购行不计入供应（C26，待 Daniel 定口径）

- **现象**：`delivery_impact.coverage` 与前端 `arrivalSchedule` 都丢弃已逾期采购行，
  缺口系统性高估；一笔昨天应到、未收货的 100 件对 coverage 的贡献是 0。
- **原因**：只有 `expected_date ≥ today` 的采购行才进供应队列；逾期在途既不算在手、
  也不算未来到货。两处口径一致但都偏保守。
- **处理**：Daniel 2026-12-02 19:42 已定：**逾期在途计入供应，但要标记好在途多少**（按今天计入，并在报告/界面标出在途量）。
- **实现**：逾期在途按今天计入供应；`make_report` 返回 `overdue_in_transit_qty`；前端 `arrivalSchedule` 返回 `overdue`/`undated` 标记，逾期重置到今天，缺日期单独排除；修改文件：`backend/delivery_impact.py`、`web/decision-planning-model.js`、`web/decision-planning.js`、`docs/acceptance-tests.md`、`tests/planning.mjs`（新增逾期用例）。
- **测试**：本地验证通过：py_compile 通过；coverage() 手算复核 D-04（缺口 0、齐套 D、在途逾期 100）及缺日期排除/准时到货两例；`node --test tests/planning.mjs` 10/10 通过（含新增逾期用例）。未提交，待 Daniel 网页上传触发 CI。
- **状态**：已修复，待 CI 验证

## B-11 — 齐套日 readyDay 目标值口径（C70，已调查：不是确认的 bug，需 Daniel 定语义）

- **调查说法**：`projectPair` 里齐套日目标值 `received+订单量−结存` 中的结存已被每日预测
  消耗扣减，而累计到货未扣预测消耗，目标被高估、齐套日偏晚（偏悲观）。
- **我的复核（2026-12-02 晚，亲读 `decision-planning-model.js:109-136` 后推导）**：
  目标值 = 订单量 − 在手 + 此前已订量 + 此前预测消耗。在“冻结消耗”语义下（只看截止
  订单日已发生的消耗），该式恰好正确；若按“含未来预测消耗”的全口径算，现行公式
  反而偏乐观（举例：在手 0、日预测消耗 10、10 天后到货 100，订单 20 件到期日当天，
  公式给齐套日 D+10，但到 D+10 时预测已吃掉 100 件，订单实际无法齐套）。
  所以“偏晚”与“偏早”取决于齐套日的定义：是否把预测需求当作与真实订单争货的承诺。
- **处理**：Daniel 2026-12-02 19:42 已定：**齐套日维持当前状态，先不计入预测消耗**。不改代码。
- **状态**：已定（维持现状，不改代码）。

## B-12 — float 单价链路（C40/C46/C66，暂缓）

- **现象**：`unit_price::float8` 与 openpyxl 导出转 float 会丢 18 位精度
  （8.333…333→8.333…334），前端预计金额 120 件得 1000.0000000000001。
- **原因**：金额链路用 float 单价而非已有的 `unit_price_exact` 文本。
- **处理**：显示层目前盖住了误差（显示仍为 1,000.00），未造成可见错账；
  改金额链路涉及前后端多处，列入后续阶段，不在今晚范围。
- **状态**：待处理（后续阶段）。

## Phase 3 — 演示数据扩展 + 一键重置 +「演示数据」角标（2026-12-02 晚）

- **内容**：种子数据从 2 供应商/1 SKU 扩到 **28 供应商、31 SKU、35 报价、20 采购行、37 收货、30 订单**。
  三条线：WPT（阀门/化工/机械港口设备）、AGATA（小家具/餐具/收纳/厨具/灯具/地毯/抱枕）、
  其他（包装/紧固件/纺织/电子配件）。拿货价约为售价 1/3（报价行尾注零售价）。
  采购行 4 逾期/6 临近（7 天内）/10 未来 1–6 周；订单覆盖最近 12 周；11/20 采购行有部分收货（po_receipts）。
- **结构**：`backend/domain.py` 新增 `SEED_*` 数据表、`SEED_SUPPLIER_IDS`/`SEED_SKU_IDS`、`seed_request_ids()`；
  原 `initialize()` 的种子插入拆为 `_seed_catalog()`（产品/地点/报价）与 `_seed_transactions()`（采购行/收货/订单），
  订单按 `days_ago` 回填 `created_at`（订单与 order_events 一并回填，销量历史才能铺满 12 周）。
- **重置**：新增 `reset_demo_data()`（按外键安全顺序删种子行：lot_movements→shipments→po_receipts→
  采购相关子表→lot_costs/stock_counts→purchase_lines→lots；order_events/corrections/sale_prices→orders；
  quote_publications/versions→quotes；再调 `_seed_catalog()`+`_seed_transactions()` 重播）与
  `POST /api/demo/reset`（`backend/connections.py`，router 前缀已是 `/api`，故路径写 `/demo/reset`）。
  只删种子行（`_seed_key` 稳定 ID / 种子 (supplier,sku) 对），用户自录数据不动。
- **角标**：`domain.read_state()` 返回 `demo_data` 布尔值（任一 种子供应商或 SKU 在库即 true）；
  顶栏品牌旁（`web/app.js` chrome()）与数据库页各加 `tag(t('演示数据','Demo data'),true)`；
  `refresh()` 变化分支补调 `chrome()`，否则首屏加载后角标不出（`ui.data` 在首次 chrome() 时还是空）。
  数据库页新增「演示数据」sheet + 重置按钮（无演示数据或 writesBlocked 时禁用），点击先 `window.confirm` 再调接口，成功后 `refresh(true)` 并 notify 计数。
- **数据一致性修补（我亲查亲修，非 DeepSeek 原出）**：DeepSeek 第一版订单/收货是各写各的，
  22/35 个（仓库，SKU）组合订了货却没库存（只有 8 单能发货）。我补了 22 行覆盖收货（按缺口+缓冲算量），
  现 30 单全有库存可发、剩余库存均为正；po_receipts 链接经模拟验证 11/20 行部分收货、链接量均 < 采购量。
- **DeepSeek 花费**：v4-pro 共 6 次调用、约 101,274 tokens（约 ¥1.1–1.8，按 B-10 的 ¥0.3–0.5/27,838 tokens 折算）。
  其中两次大提示词调用（Call 1、Call 1b）各烧掉 20,000 reasoning tokens、content 为空（`finish_reason=length`），
  合计浪费约 49,483 tokens（约 ¥0.5–0.9）。教训与 B-09 一致：**大任务必须拆小**——
  拆成纯数据表（Call 1a、1b1）后一次成功；含完整 `initialize()` 重写的长提示词必烧空。
- **纠正 DeepSeek 的两处错**：(1) Call 3 重写了整个 `databasesView()`，凭空编了不存在的 `ui.data.sources` 结构——
  只取了它的演示 sheet，保留原函数原样；(2) Call 3 的成功 notify 写成 `notify(t(zh,en))` 单参数，
  而 `notice()` 渲染的是 `t(notice.zh, notice.en)`，英文下会显示 undefined——已改回 `notify(zh, en)` 双参数。
  另：Call 2 用了 `pg_advisory_lock`（会话级），已按代码库惯例改回 `pg_advisory_xact_lock`。
- **测试**：`python -m py_compile backend/domain.py backend/connections.py` 通过；`node --check web/app.js` 通过；
  `node --test tests/planning.mjs` 10/10 通过。`web/app.js` 原文件是 CRLF，Python 写入时一度整文件转 LF（diff 2142 行），已转回 CRLF，diff 只剩 21 增 3 删。
- **待 Windows CI 验证**：启动后种子行数（28/31/35/20/37/30）；30 订单全部 shipped（无 shortage pending）；
  `POST /api/demo/reset` 调两次、计数稳定、用户自录行存活；`(supplier_id,sku)=ANY(复合数组)` 的 psycopg 3 适配；
  顶栏角标各页可见、数据库页重置按钮可用。
- **状态**：已实现并本地验证，未提交，待 CI 验证。

## Phase 4（2026-12-02 晚）——卫星地图移除、健康检查页、AI 采纳/不采纳记录

- **卫星地图移除（我亲手做，非 DeepSeek——机械删除手工更安全）**：删除 `web/satellite-layer.js`、
  `web/satellite-view.js`、`web/satellite-sources.js`、`web/geo/SATELLITE-SOURCES.txt`、
  `web/geo/maptiler-logo.svg`（仅卫星署名用，已成孤儿）。`web/trace-map.js` 删 SatelliteView import、
  `this.imagery` 创建/更新/销毁、`imageryDraft` 透传、`<foreignObject data-tm-imagery>` 卫星画布、
  空的 basemap-switch div、imagery-panel div、`focusedMapControl` 里的 `data-tm-basemap` /
  `data-tm-image-key`；`web/trace-map.css` 删 basemap-switch、satellite、imagery-panel/row、
  image-settings/form、`.tm-satellite-mode` 规则，`.tm-attribution img` 规则亦删，
  pointer-events 规则只保留 `[data-tm-map-labels]`。d3 粗糙地球仪保留。
  全仓 grep "satellite" 只剩 `docs/work-log.md:95` 的 B-07 历史记录（允许保留）。
  `web/trace-map.js` 是 CRLF，已保留（400 行 CRLF），`node --check` 通过。
- **健康检查后端**：`backend/connections.py` 新增 `GET /api/health/detail`（路由前缀 `/api`），
  返回 `{ok, version, port, pg_port, url, workspace, databases, demo_data, ai}`。
  逐源：removed → status removed；mode api → external（带 url）；local → 对主表做 `COUNT(*)`（3 秒
  statement timeout，`SET LOCAL` 在 `conn.transaction()` 内），出错 → status error + 截断报错信息、
  顶层 ok=false。demo_data 查种子供应商 id 是否在 supply 的 locations 里（supply 被删/外部/出错时为 False）。
  AI 段用 `ai_connections.current()` + `public()`，出错给 unavailable 默认值，绝不含密钥材料。
  端点对病态数据库和缺 AI 配置永不抛错。
- **健康检查页**：`web/app.js` 新增 health 页（导航可达）：`ui.health`、pageDefs
  `health:['pulse','健康检查','Health check','Health']`、pulse SVG 图标、renderPage 映射、
  `openPage` 调 `loadHealth()`、`'load-health'` 点击重查、`loadHealth()` + `healthView()`。
  三张 sheet：应用（版本/端口/URL/工作区）、数据库（逐库表 + 演示数据角标）、AI（模式/模型/标签/
  密钥已配 + recovery 警告）。只读，无写操作。`web/app.js` 是 CRLF，已保留（1,131 行 CRLF），`node --check` 通过。
  纠正 DeepSeek 一处错：它用的 `<p class="error">` / `<p class="bad">` 在 `web/styles.css` 里不存在，
  已改成 `error-text` / `notice bad`。
- **AI 采纳/不采纳记录后端**：`backend/schema.py` 的 SUPPLY 加 `ai_suggestion_log` 表（sequence `ai_log_no`，
  id `'AIL-' || nextval('ai_log_no')::text`；sku / warehouse_id 为纯文本、**故意无外键**——
  记录绝不能挡产品/仓库删除或演示重置；suggestion_kind 默认 'purchase'，suggested_qty numeric(30,18) >= 0，
  decision CHECK IN ('followed','overridden')，actual_qty numeric，note 最长 500，context jsonb 默认 '{}'，
  created_at；索引 `ai_log_created`）。新文件 `backend/ai_log.py`：路由前缀 `/api/ai/log`，
  POST 写入（`domain.connect("supply")`，Jsonb 存 context）并返回行（Decimal→float，created_at→ISO）；
  GET limit 夹 1..500、可按 sku 精确过滤、最新在前。`backend/service.py` 接线：
  run_service import 加 ai_log，`app.include_router(ai_log.router, dependencies=local_only)`。
  `service.py` 混合 CRLF/LF，改动处已恢复 CRLF（domain.router 行一度被我改成 LF，已修回）。
- **AI 记录前端**：`web/decision-planning.js`（LF）新增「提示记录」tab：state 变量
  `logRows/logSku/logError/logBusy`；tabs 加 `['log',t('提示记录','AI log')]`、views 加 `log:logPanel`；
  `logPanel()`（`ts` 时间格式化 helper）：显示当前配对的建议（建议量/最晚下单日/首次缺货量/采购缺口），
  「采纳建议」「不采纳」按钮 + 可选实际订购量与备注输入，GET `/api/ai/log?sku=…` 拉历史（最新在前，
  有 async-load 守卫）；host.onclick 处理 `log-follow` / `log-override`，POST 到 `/api/ai/log`
  （context 含 deadline、首次缺货日/量、net_requirement、on_hand），成功后刷新列表并提示。
  纠正 DeepSeek 两处错：(1) 建议行用的 `esc()` 在本文件不存在（只有 `escape`），已改成 `escape()`；
  (2) 历史表行未转义——本文件的 `table()` 只转义表头，行内值须自己转义（代码库惯例是 `.map(cell)`，
  见第 68/141/145/153/169 行），已给 log 行加 `.map(cell)`。
- **DeepSeek 花费**：v4-pro 共 4 次调用、48,789 tokens（Call 1 12,079；Call 2 11,942；Call 3 7,858；
  Call 4 16,910，其中 reasoning 11,952——提示词里多处自我修正的说明让它想了很久）。
  按 B-10 的单价折算约 ¥0.5–0.9。Phase 4 累计约 ¥0.5–0.9；今晚累计约 ¥2.1–3.4。
- **测试**：`python -m py_compile backend/connections.py backend/schema.py backend/service.py backend/ai_log.py` 通过；
  `node --check web/app.js web/decision-planning.js` 通过；trace-map.js 在 /tmp 副本上 `node --check` 通过；
  `node --test tests/planning.mjs` 10/10 通过。种子数据与 B-10/C26-C70 逻辑未动。
- **待 Windows CI 验证**：`GET /api/health/detail` 在真实启动下返回（版本 0.0.1、端口、三个库 ok + 行数、
  demo_data true、AI 段）；健康页三张 sheet 渲染、重查按钮可用；`POST /api/ai/log` + `GET /api/ai/log`
  往返；决策规划页「提示记录」tab 采纳/不采纳能记入并显示；trace map 只剩 d3 地球仪、仍可正常用；
  停用一个数据库后健康页报 error 且顶层 ok=false（不 500）。
- **状态**：已实现并本地验证，未提交，待 CI 验证。

## Phase 5（2026-12-02 晚）——打包：B-02 中文路径修复 + B-03 预装依赖 + PyInstaller + Inno Setup 安装器

- **B-02 中文/非 ASCII 路径首次启动报错**：现象——安装到中文路径（如 `D:\测试\OpeVision`）首次启动 initdb 报错。
  原因三处：(1) `backend/portable-env.cmd` 仍有 E: 检查（`if /i not "%~d0"=="E:"` 拒绝启动），Phase 2 只删了 runtime.py 的检查；
  (2) `backend/runtime.py` 的 `initdb_share()` 只依赖 `tempfile.TemporaryDirectory`（走 %TEMP%，而 TEMP 已被
  portable-env.cmd 指向安装目录下的 `.runtime\temp`，中文安装路径下仍非 ASCII），无回退；
  (3) `cluster_directory()` 用 `textsend(current_setting('data_directory'))` 再 `decode("mbcs")`，走 ANSI 代码页，
  超出代码页的字符会坏。改动：portable-env.cmd 删 E: 检查（保留 `@echo off` 与全部环境变量设置）；
  runtime.py `initdb_share()` 先试 `TemporaryDirectory`，其路径非 ASCII 时回退到 `%SystemRoot%\Temp\opevision-initdb-<随机>`
  （恒为 `C:\Windows\Temp`，纯 ASCII），用完即删，只有两处都非 ASCII 才 raise；
  `cluster_directory()` 改用 `SELECT current_setting('data_directory')` 直接取 psycopg 按 client_encoding=utf8
  解码的 str，去掉 textsend + mbcs。另补一处冻结适配：runtime.py 的 ROOT 在冻结模式下取
  `Path(sys.executable).resolve().parent`（安装目录），源码模式仍用 `__file__` 派生，保证 `.runtime` /
  `node_modules` / `web` 在打包版中都落在 exe 旁边。
- **B-03 首次启动联网下载依赖**：现象——首次启动 `Start.cmd` 建 `.venv`、pip 装 requirements.txt、`npm ci` 下载
  @embedded-postgres。改动：PyInstaller 打包（见下）使运行不再建 venv、不再 pip；`Start.cmd` 改为双模式——
  存在 `OpeVision.exe` 时直接跑 exe（不走 venv/pip/npm），不存在时走原有源码流程（npm ci 仍只在
  `pg_ctl.exe` 缺失时跑，作为源码模式兜底）；构建时跑一次 `npm ci --ignore-scripts`，把
  `node_modules/@embedded-postgres` 随安装包分发。
- **PyInstaller（新增 `opevision.spec`）**：入口 `launch.py`，onedir（输出目录 `OpeVision`，启动更快、数据文件易定位），
  `console=True`（服务需写日志）；datas 为 `web/` → `web`、`backend/prompts/` → `backend/prompts`；
  hiddenimports 含 uvicorn/fastapi/psycopg/scipy/openpyxl/defusedxml/multipart 及全部 backend 子模块；
  `contents_directory='.'` 使 PyInstaller 6.x 的数据文件落在 exe 旁边（而非 `_internal`），与冻结 ROOT 查找一致。
  `launch.py` 冻结适配：`start_service()` 在冻结模式下 `Popen([sys.executable, "serve"])`（exe 自身作 serve 子命令），
  源码模式仍用 `[sys.executable, "-X", "utf8", "-u", <ROOT>/launch.py, "serve"]`。
- **安装器（新增 `installer/opevision.iss`，Inno Setup）**：用户自选安装目录，默认 `C:\OpeVision`（全英文）；
  把 PyInstaller onedir 输出全部 + `node_modules/@embedded-postgres/windows-x64` 全部 + `Start.cmd` / `Stop.cmd` /
  `backend/portable-env.cmd` / `backend/refresh_shortcut.vbs` / `LICENSE` / `README.md` / `VERSION-NOTE.md`
  装到所选目录下；不写注册表（除标准卸载项）、不写 %APPDATA%/系统目录（零外泄）；开始菜单快捷方式指向
  `OpeVision.exe`，桌面图标为可选项（默认不勾）；安装完成默认勾选运行；不做代码签名；不删 `.runtime` 数据目录
  （重装不丢数据）。输出 `installer\output\OpeVision-0.0.1-Setup.exe`。
- **工作流（`.github/workflows/windows-build.yml`）**：删 `subst E:` 步骤与全部 `working-directory: E:\`；
  升级 checkout@v4→v5、setup-python@v5→v6、setup-node@v4→v6（清 Node 20 弃用警告）；
  新增打包步骤：`pip install pyinstaller` → `pyinstaller opevision.spec` → `choco install innosetup -y` →
  `iscc installer\opevision.iss`（iscc 不在 PATH 时回退到 `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`）→
  `actions/upload-artifact@v4` 上传安装器（`OpeVision-installer`，`if-no-files-found: error`）；
  保留全部原有测试步骤（planning.mjs、launcher.py、test_import_basis.py、冒烟测试）与冒烟的 15 分钟超时；
  顶部注释更新：E: 检查已删，应用可跑在任意盘符与任意（含中文）路径。
  纠正 DeepSeek 一处错：它把冒烟测试重写成了凭空编造的版本（`python run.py`——仓库根本没有 run.py；
  轮询 `http://127.0.0.1:5000/api/health`——端口是错的，应用用 8765；用 Stop-Process 杀进程而非
  `python launch.py stop`）。已按原冒烟步骤原样恢复（launch.py start/stop、经 backend.runtime 取 URL、
  校验 application==supply-desk、跑 run_database.py），只去掉 working-directory。
  另纠正一处：按计划“删前 4 行”改 portable-env.cmd 时一度连 `@echo off` 也删了（E: 检查实际是第 2–5 行），已恢复。
- **DeepSeek 花费**：v4-pro 共 6 次调用、66,287 tokens（Call 1 runtime B-02：6,248；Call 2 launch 冻结：1,597；
  Call 3 spec：19,557；Call 4 Start.cmd：6,561；Call 5 iss：19,620；Call 6 工作流：12,704），
  按 B-10 单价折算约 ¥0.7–1.2。注意：spec 与 iss 两次文件生成各烧了约 18,000 reasoning tokens（共 57,230 推理 tokens），
  但都正常出码（finish=stop），与 flash 的空正文不同。Phase 5 累计约 ¥0.7–1.2；今晚累计约 ¥2.8–4.6。
- **测试**：`python -m py_compile backend/runtime.py launch.py opevision.spec` 通过；
  `node --test tests/planning.mjs` 10/10 通过；工作流 YAML 合法（yaml.safe_load 通过），无 subst、无 `E:\`、
  无旧版 actions。种子数据、B-10/C26-C70、Phase 3 演示数据、Phase 4 健康检查/AI 记录均未动。
- **待 Windows CI 验证**：PyInstaller 构建成功、exe 能启动、`/api/health` 正常；Inno Setup 安装器生成、默认路径英文、
  可改选中文/其他目录并正常安装；中文路径安装后首次启动成功（L-01）；断网首次启动成功（L-02）；
  安装后目录树快照确认零外泄（L-03/L-04）；工作流无 Node 20 警告（L-05）；打包版 planning.mjs 10/10 与冒烟通过（L-06）。
- **状态**：已实现并本地验证，未提交，待 CI 验证。
