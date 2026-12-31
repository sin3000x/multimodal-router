# Multimodal Router

独立的多式联运路径计算引擎与 HTTP 服务（零第三方运行时依赖，基于 Node.js 24 ESM + 内置 `node:sqlite`）。

给定任意两个节点（城市、港口、机场、UN/LOCODE、IATA 三字码、或 `lon,lat` 经纬度），自动生成并评估多条海运、空运、铁路、公路及咽喉绕行备选方案。

有关临时口岸名单、适用地区、换装组合、缓存及验证步骤，请参阅[候选口岸与组合搜索](docs/GATEWAYS.md)。

## 数据来源

- **MARNET 全球海运航道网** (`eurostat/searoute` / `genthalili/searoute-py` `marnet_searoute.geojson`)：4,109 条全球海上航段及 13 个咽喉标识（苏伊士、曼德、霍尔木兹、马六甲、巽他、好望角、直布罗陀、巴拿马等），编译时自动处理跨 180° 经线拼接与 T 型节点切分，形成全联通单连通分量（6,706 顶点 / 12,956 边）。
- **全球港口位置表** (`ports.geojson`，含 UN/LOCODE)：与业务精选节点合并，按 `portTier`（Tier 1 远洋母港 / Tier 2 区域及绕行枢纽 / Tier 3 普通支线港）分级，并通过空间网格与陆地掩膜（`land-mask.mjs`）自动吸附至 MARNET 海运顶点，过滤隔海相望的无效短驳港口。
- **OurAirports 全球机场库** (`airports.csv`，Public Domain) 与 **全球定期航线/全货机网** (`Jonty/airline-route-data` `airline_routes.json` + 全货机干线补充)：筛选具备定期航班的 `large_airport` / `medium_airport` 及主要货运枢纽，编译为 **28,323 条**航线边（`airnet`），支持真实 0/1/2 次中转、空域暴露标注、默认乌克兰禁飞区及用户避让空域的绕行里程估算与安克雷奇（`ANC`）技术经停。
- **Natural Earth 1:10m 全球干线公路网** (`ne_10m_roads.geojson`)：过滤轮渡与在建路段，经微断头焊接（`<= 3.5 km`）与二度节点拓扑缩并后形成紧凑陆路图 `roadnet`（20,045 顶点 / 27,368 边），支持同大陆任意节点 A* 沿陆路自动绕行（如威海→大连环渤海公路）。
- **内置主数据与地理拓扑快照 (`data/reference/`)**：
  - 随 Git 直接内置自包含快照（迁自 `supply-network-reference v1.5.2`，已停止上游同步；如需临时覆盖目录，支持 `SUPPLY_REF_DIR` 环境变量）。
  - 核心数据：全球国家、城市、港口、机场锚点（`anchors.json`）、城市-港口组（`port-groups.json`）、区域维表（`regions.json`）及许可声明（`LICENSE`、`NOTICE`）。
  - 拓扑与地理数据：咽喉与空域绑定（`topology/chokepoint-bindings.json`，含 `CP_SUEZ` / `CP_BAB` 耦合、MARNET 通道映射、乌克兰默认禁飞区与可调绕行系数）、全货机补充航线（`topology/air-freighter-links.json`）、83 条欧亚与中东非陆铁走廊（`topology/land-corridors.json`）、全球港口/机场中文译名索引（`i18n/zh-names.json`）及世界国家边界（`geo/countries.geojson`）。
  - 原始图谱数据清单（`sources/upstream-datasets.json`）：仅在本地重新编译 `graph.json` 时需要 6 个原始地理文件（`marnet_searoute.geojson`、`ports.geojson`、`airports.csv`、`airline_routes.json`、`fir_boundaries.geojson`、`ne_10m_roads.geojson`），由 `npm run fetch:data` 下载并校验 SHA-256 至 `data/raw/`。
  - `topology/transfer-hubs.json` 提供海运枢纽分级、按优先级排列的海空联运港机配对和应急港口侧别。编译图的港口节点可通过 `sideOf` 按咽喉锚点查询侧别。
  - 本地保留预计算场景和参考锚点的路由兼容规则，维持已有港口、机场的候选资格和路由坐标。

## 节点编号规范（复用国际标准代码）

- **国家/地区 (`country`)**：直接使用 **ISO 3166-1 alpha-2**（如 `CN`、`NL`、`AE`、`SA`、`MX`）。
- **机场 (`airport`)**：直接使用 **IATA 三字码**（如 `SZX`、`HKG`、`AMS`、`DXB`、`IST`、`ICN`、`LAX`）。
- **港口与城市 (`port` / `city`)**：直接使用 **UN/LOCODE 五位码**（如 `CNSNZ`、`CNSGH`、`CNYTN`、`CNSHK`、`HKHKG`、`NLRTM`、`NLAMS`、`AEJEA`、`SADMM`、`SAJED`、`MXLZC`、`MXVER`）；同址城市与港口（如 `HKHKG`、`TRIST`、`OMMCT`）统一合并为多职能节点（`functions: ['city', 'port']`）。
- **陆铁枢纽与口岸**：有 UN/LOCODE 者复用标准码（`CNALA`、`PLMLW`、`CNMZH`、`RUZAB`、`DEDUI`、`KZAAU`、`AZBAK`、`GETBS`、`KENBO`、`UGKLA`、`ZMLUN`、`SDKRT`），无通用编码的咽喉/空域/边界走廊保留规范语义编码（`CP_*`、`AS_*`、`BORDER_*`、`RB_KHORGOS`、`SEA_CASPIAN`）。
- **标准锚点 ID 与行业别名**：同时支持传入 `<kind>:<code>` 格式的锚点 ID（如 `city:CNSNZ`、`port:CNYTN`、`chokepoint:strait-of-hormuz`、`airspace:russia`），以及常用的行业代码别名（`CNSZX`、`CNCAN`、`IDBTH`），查询与 `avoid` 会自动归一化至引擎标准编码并共享同一缓存键。

## 避免冗余重算（参考 WorldMonitor 模式）

1. **版本化不可变图产物 (`graphVersion`)**：`build-graph.mjs` 为编译后的拓扑计算确定性 SHA-256 指纹，路由版本、口岸策略或查询参数变化时使用新的缓存键；图谱升级自动清理旧版本缓存。
2. **双层持久化缓存 (`src/cache/route-cache.mjs`)**：
   - **L1 内存 LRU** + **L2 SQLite (`var/route-cache.sqlite`)** + **并发 Single-Flight 去重**。
   - 查询前将中英文名/代码统一规范化为节点 ID 并排序参数，不同别名的等价查询直接共享同一缓存键。
   - 调用方可通过 `POST /v1/precompute` 显式传入 `pairs` 批量预热缓存。

## 快速开始

`data/reference/` 与 `data/compiled/` 均已随仓库内置，克隆后可直接预计算并启动服务。仅在需要重新编译 `graph.json` 时，运行 `npm run fetch:data` 下载并校验 6 个原始地理数据文件至 `data/raw/`。

```bash
# 1. （仅重编译图谱时需要）下载并校验原始地理数据到 data/raw/
npm run fetch:data

# 2. 编译版本化多式联运图谱到 var/compiled/（可选，仓库自带基线图谱）
npm run build:graph

# 3. 启动 HTTP 服务 (默认 http://127.0.0.1:4180)
npm start

# 4. 运行单元测试与接口集成测试
npm test
```

## 后台服务与内网更新

通过 [scripts/service.sh](scripts/service.sh) 管理后台服务（默认监听 `0.0.0.0:4180`）：

```bash
npm run service:start         # 启动后台服务
npm run service:stop          # 停止后台服务
npm run service:restart       # 普通重启（保留已有 SQLite 缓存，适合前端或非算法调整）
npm run service:rebuild       # 停服 -> 清空 SQLite 缓存 -> 启动（适合路由/成本算法更新）
npm run service:update        # 与 rebuild 等价，不再拉取外部参考仓
npm run service:update:graph  # 先校验/下载 6 个原始地理数据并重编译图谱，再执行 rebuild
npm run service:status        # 查看进程与 /health 状态
npm run service:logs          # 查看最近日志
```

`data/compiled/` 保存 Git 追踪的基线，`var/compiled/` 保存 Git 忽略的运行时产物。前台和后台服务都优先加载运行时图谱及其清单。没有运行时图谱时，使用仓库基线图谱。

`service:rebuild` 和 `service:update` 沿用当前图谱。`service:update:graph` 生成运行时图谱，后续普通更新和重启继续使用它。要切回随 Git 更新的基线图谱，先移走 `var/compiled/graph.json` 和 `var/compiled/manifest.json`，再执行 `npm run service:rebuild`。

发布时如需有意更新 Git 基线，执行 `npm run build:graph -- --baseline`。

### 服务日志与轮转

后台服务的标准输出和错误输出汇入 `var/multimodal-router.log`，包含启停、HTTP 访问和服务错误。访问日志记录 UTC 接收时间、请求方法、路径、状态码和服务端总耗时，省略查询参数与请求体。

默认日志达到 10 MiB 时轮转，保留 5 份历史文件，`.1` 是最新的一份。可在启动或重启时通过 `SERVICE_LOG_MAX_BYTES` 和 `SERVICE_LOG_ARCHIVES` 调整。使用 `npm run service:logs -- -f` 持续查看当前日志，会跟随轮转切换到新文件。

`/v1/routes` 和 `/v1/routes/compare` 的访问日志还包含读取和解析入参耗时（`readMs`）以及校验耗时（`validationMs`）。如果客户端等待很久而服务端耗时很短，可按请求时间对照客户端的 DNS、连接和首字节计时。

前台直接运行 `npm start` 时，服务日志输出到终端。由 systemd 或容器启动时，可由对应的运行环境管理日志保留。

### 企业内网 / HTTPS 代理更新

`data/reference/` 与 `data/compiled/graph.json` 已随仓库提交，内网仅运行服务与 `precompute`（不跑 `build:graph`）时，无需访问任何外部仓库：

```bash
git pull origin main
npm run service:update
```

- `service:update -- --build-graph` 与 `fetch:data` 均已内置 `NODE_USE_ENV_PROXY=1`，会自动读取内网的 `HTTP_PROXY` / `HTTPS_PROXY`，仅在 `data/raw/` 缺少或校验不一致时按 `data/reference/sources/upstream-datasets.json` 下载 6 个原始地理文件（加 `--force` 可强制重下）。
- 若需要重编译 `var/compiled/graph.json`：
  ```bash
  npm run service:update:graph
  ```
- 若内网代理网关使用企业自签证书，优先在拉取命令前指定企业根证书：
  ```bash
  NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem npm run service:update:graph
  ```
  临时单次拉取也可先关闭 TLS 校验仅拉取原始数据，再单独执行 `build:graph` 与 `service:rebuild`（不要将 `NODE_TLS_REJECT_UNAUTHORIZED=0` 写入全局环境变量或带入常驻服务）：
  ```bash
  NODE_TLS_REJECT_UNAUTHORIZED=0 npm run fetch:data -- --force
  npm run build:graph && npm run service:rebuild
  ```

## 文档索引

- **算法与架构设计**：[docs/ALGORITHM.md](docs/ALGORITHM.md)（分模态寻路算法、成本/时效评分公式、WorldMonitor 缓存模式与维护指南）
- **HTTP API 文档**：[docs/API.md](docs/API.md)（由 [src/lib/api-docs-data.mjs](src/lib/api-docs-data.mjs) 通过 `npm run docs:api` 自动生成）

## HTTP API

完整接口参数、字段说明、调用示例与错误码详见 [docs/API.md](docs/API.md)，模型参数与计算公式详见 [docs/PARAMETERS.md](docs/PARAMETERS.md)。

- `GET /health` — 服务健康状态、图谱版本、航线快照日期、构建统计与缓存命中率
- `GET /v1/nodes?q=...&type=...&limit=...` — 节点搜索与自动补全
- `GET /v1/graph/nodes` — 全量带坐标图谱节点列表
- `GET /v1/graph/links` — 全量海运航段与陆铁走廊坐标连线
- `GET /v1/chokepoints` — 规范咽喉与空域列表
- `GET / POST /v1/routes` — 多式联运多路径计算，支持通过 `via` 指定有序中转点（如 `from=CNSZX&via=TRMER&to=AEDXB&avoid=CP_HORMUZ`）
- `GET / POST /v1/routes/compare` — 基线 vs 咽喉受阻对比分析（返回 `affected`, `alternatives`, `landSubstitutions`, `impactSummary` 及 `deltaDays` / `costMultiplier`）
- `POST /v1/precompute` — 触发指定 OD 与场景批量预热（`pairs` 必填）
