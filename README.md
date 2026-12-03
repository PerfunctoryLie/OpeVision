# OpeVision

> **English summary:** OpeVision is a personal, single-machine supply-chain analysis platform for learning and demonstration — not for production use. It links sales, warehouse inventory and purchasing data by SKU, with availability/shortage alerts, batch traceability, supplier price comparison and an LLM assistant. Backend: Python FastAPI + embedded PostgreSQL. Frontend: vanilla JS with a d3-geo globe. Windows-only. Current release: **0.0.1 developer preview** (see [VERSION-NOTE.md](VERSION-NOTE.md)).

OpeVision 是一个个人供应链运营与分析系统：把销售、仓库库存和采购数据按 SKU 打通，提供可售/缺货提醒、批次追溯、供应商比价和 LLM 助手。**定位是展示 / 练习平台，不用于生产，不对外提供服务保证。**

## 作者 / Contact

OpeVision 是 Shize Yu（Daniel）的个人练习项目，用于练手供应链分析与相关工具。欢迎下载试用；如有问题或反馈，欢迎联系：

- Email：yushize0@gmail.com
- LinkedIn：[linkedin.com/in/shize-yu-4b54922a4](https://www.linkedin.com/in/shize-yu-4b54922a4)

## 技术栈

| 部分 | 技术 |
|---|---|
| 后端 | Python 3.13 + FastAPI + uvicorn |
| 数据库 | 内嵌 PostgreSQL（`@embedded-postgres/windows-x64`，无需另装数据库服务） |
| 数据层 | 原生 psycopg v3，无 ORM |
| 前端 | 原生 JS / CSS / HTML，d3-geo 地球仪 |
| 其他 | openpyxl（Excel 导入导出）、scipy |

## 系统要求

- **仅支持 Windows x64**（用到 `.cmd` 启动脚本、Windows DPAPI 加密保存的 API Key、内嵌 PostgreSQL 的 Windows 构建、专用 Edge 配置）。
- 本机需装好 Python 3.13 和 Node.js 24（含 npm）。
- 首次启动需要联网：自动创建 `.venv` 并安装 Python 依赖、执行 `npm ci` 安装内嵌 PostgreSQL。
- **已知限制（当前预览版）：代码基线要求解压到 E 盘才能启动**（`backend/runtime.py` 有 E 盘检查），且安装路径须为纯英文。后续版本会去掉这两个限制，见 [VERSION-NOTE.md](VERSION-NOTE.md)。

## 本地运行

1. 把仓库解压到 `E:\` 下的英文路径，例如 `E:\OpeVision`。
2. 双击 `Start.cmd`。首次启动会自动安装依赖并初始化内嵌数据库，完成后打开应用（默认 `http://127.0.0.1:8765`）。
3. 停止用同目录的 `Stop.cmd`。

应用、数据库、运行文件和导出全部留在解压目录内（`.runtime/`、`.venv/`、`node_modules/`、`Exports/`），不写 AppData、注册表等系统位置。API Key 由 Windows DPAPI 加密保存在 `.runtime/ai-connection.dpapi`，换机器/换用户后需重新输入。

## 目录结构

```
Start.cmd / Stop.cmd     启动 / 停止入口
launch.py                启动器（服务启停、版本握手、健康检查）
backend/                 FastAPI 后端（分析、比价、报价导入、收货核验、决策记录等）
web/                     前端（原生 JS；含报价模板 xlsx）
tests/                   测试：tests/planning.mjs（Node）、tests/launcher.py、
                         tests/run_database.py + tests/database_cases.py（需应用先启动）
requirements.txt         Python 依赖
package.json             Node 依赖（内嵌 PostgreSQL）
```

## 测试

```cmd
:: 前端逻辑测试（不需要数据库）
node --test tests/planning.mjs

:: 启动器握手测试（不需要数据库）
python tests/launcher.py

:: 数据库回归测试（需要先启动应用，见 tests/run_database.py）
python tests/run_database.py
```

GitHub Actions（`.github/workflows/windows-build.yml`）在每次 push / PR 时于 `windows-latest` 上跑上述全部测试，另加冒烟测试：启动应用、请求 `/api/health`、跑数据库回归用例。

## 版本

当前版本：**0.0.1 开发者预览版**。版本号含义与代码基线的关系见 [VERSION-NOTE.md](VERSION-NOTE.md)。正式打包（安装器、预装依赖、去掉 E 盘限制）完成前，请把 0.0.1 当作开发快照使用。

## 许可证

MIT，见 [LICENSE](LICENSE)。
