# Multimodal Router

独立的多式联运路径计算引擎与 HTTP 服务（零第三方运行时依赖，基于 Node.js 24 ESM + 内置 `node:sqlite`）。

给定任意两个节点（城市、港口、机场、UN/LOCODE、IATA 三字码、或 `lon,lat` 经纬度），自动生成并评估多条海运、空运、铁路、公路及咽喉绕行备选方案，同时支持导出兼容 `supply-chain-risk-radar` 的静态快照。

## 数据来源

- **MARNET 全球海运航道网** (`eurostat/searoute` / `genthalili/searoute-py` `marnet_searoute.geojson`)：4,109 条全球海上航段及 13 个咽喉标识（苏伊士、曼德、霍尔木兹、马六甲、巽他、好望角、直布罗陀、巴拿马等），编译时自动处理跨 180° 经线拼接与 T 型节点切分，形成全联通单连通分量（6,704 顶点 / 12,954 边）。
- **全球港口位置表** (`ports.geojson`，含 UN/LOCODE)：与业务精选节点合并，按 `portTier`（Tier 1 远洋母港 / Tier 2 区域及绕行枢纽 / Tier 3 普通支线港）分级，并通过空间网格与陆地掩膜（`land-mask.mjs`）自动吸附至 MARNET 海运顶点，过滤隔海相望的无效短驳港口。
- **OurAirports 全球机场库** (`airports.csv`，Public Domain) 与 **全球定期航线/全货机网** (`Jonty/airline-route-data` `airline_routes.json` + 全货机干线补充)：筛选具备定期航班的 `large_airport` / `medium_airport` 及主要货运枢纽，编译为 **28,323 条**航线边（`airnet`），支持真实 0/1/2 次中转、空域暴露标注、默认乌克兰禁飞区及用户避让空域的绕行里程估算与安克雷奇（`ANC`）技术经停。
- **Natural Earth 1:10m 全球干线公路网** (`ne_10m_roads.geojson`)：过滤轮渡与在建路段，经微断头焊接（`<= 3.5 km`）与二度节点拓扑缩并后形成紧凑陆路图 `roadnet`（20,045 顶点 / 27,368 边），支持同大陆任意节点 A* 沿陆路自动绕行（如威海→大连环渤海公路）。
- **主数据与地理拓扑数据源 (`supply-network-reference` v1.4.0)**：
  - 通过 `npm run fetch:data` 默认同步 `core`、`topology`、`geo-raw` 三包至 `data/supply-network-reference/`（也支持按需追加 `catalog-ports`、`catalog-airports`；本地联调支持 `SUPPLY_REF_DIR=../supply-network-reference/dist` 覆盖）。
  - `core` 包：全球国家、城市、港口、机场锚点（`anchors.json`）、87 条重点线路 OD 队列（`sites.json`、`lanes.json`）及城市-港口组（`port-groups.json`）。
  - `topology` 包：咽喉与空域绑定（`topology/chokepoint-bindings.json`，含 `CP_SUEZ` / `CP_BAB` 耦合、MARNET 通道映射、乌克兰默认禁飞区与可调绕行系数）、全货机补充航线（`topology/air-freighter-links.json`）、83 条欧亚与中东非陆铁走廊（`topology/land-corridors.json`）、全球港口/机场中文译名索引（`i18n/zh-names.json`）及世界国家边界（`geo/countries.geojson`）。
  - `geo-raw` 包与未随包发布的原始图谱数据：`v1.3.0+` 出于许可合规，`geo-raw` 仅包含 `airports.csv`、`fir_boundaries.geojson` 与 `ne_10m_roads.geojson`；构建图谱所需的 `marnet_searoute.geojson`、`ports.geojson` 与 `airline_routes.json` 由 `npm run fetch:data` 依据 `sources/upstream-datasets.json` 自动同步并校验 SHA-256 至 `data/raw/`。
  - `topology/transfer-hubs.json` 提供海运枢纽分级、按优先级排列的海空联运港机配对和应急港口侧别。编译图的港口节点可通过 `sideOf` 按咽喉锚点查询侧别。
  - 本地保留预计算场景和参考锚点的路由兼容规则，维持已有港口、机场的候选资格和路由坐标。

## 节点编号规范（复用国际标准代码）

- **国家/地区 (`country`)**：直接使用 **ISO 3166-1 alpha-2**（如 `CN`、`NL`、`AE`、`SA`、`MX`）。
- **机场 (`airport`)**：直接使用 **IATA 三字码**（如 `SZX`、`HKG`、`AMS`、`DXB`、`IST`、`ICN`、`LAX`）。
- **港口与城市 (`port` / `city`)**：直接使用 **UN/LOCODE 五位码**（如 `CNSNZ`、`CNSGH`、`CNYTN`、`CNSHK`、`HKHKG`、`NLRTM`、`NLAMS`、`AEJEA`、`SADMM`、`SAJED`、`MXLZC`、`MXVER`）；同址城市与港口（如 `HKHKG`、`TRIST`、`OMMCT`）统一合并为多职能节点（`functions: ['city', 'port']`）。
- **陆铁枢纽与口岸**：有 UN/LOCODE 者复用标准码（`CNALA`、`PLMLW`、`CNMZH`、`RUZAB`、`DEDUI`、`KZAAU`、`AZBAK`、`GETBS`、`KENBO`、`UGKLA`、`ZMLUN`、`SDKRT`），无通用编码的咽喉/空域/边界走廊保留规范语义编码（`CP_*`、`AS_*`、`BORDER_*`、`RB_KHORGOS`、`SEA_CASPIAN`）。
- **参考仓标准 ID 与向后兼容**：同时支持传入 `supply-network-reference` 的 `<kind>:<code>` ID（如 `city:CNSNZ`、`port:CNYTN`、`chokepoint:strait-of-hormuz`、`airspace:russia`），以及保留的旧编号（`CNSZX`、`CNCAN`、`IDBTH`、`CITY_SZ`、`PORT_YANTIAN`、`AP_SZX`、`CTY_CN` 等），查询与 `avoid` 会自动归一化至引擎标准编码并共享同一缓存键。

## 避免冗余重算（参考 WorldMonitor 模式）

1. **版本化不可变图产物 (`graphVersion`)**：`build-graph.mjs` 为编译后的拓扑计算确定性 SHA-256 指纹，图谱不变则所有缓存永久有效；图谱升级自动清理旧版本缓存。
2. **双层持久化缓存 (`src/cache/route-cache.mjs`)**：
   - **L1 内存 LRU** + **L2 SQLite (`var/route-cache.sqlite`)** + **并发 Single-Flight 去重**。
   - 查询前将中英文名/代码统一规范化为节点 ID 并排序参数，不同别名的等价查询直接共享同一缓存键。
3. **批量预计算与咽喉倒排索引 (`scripts/precompute.mjs`)**：
   - 一次批处理预热全部 87 条业务 OD × 5 个咽喉受阻场景（基线、红海苏伊士、霍尔木兹、马六甲、巴拿马）写入 SQLite，并原子产出 `var/compiled/precomputed.json`（含咽喉倒排索引 `chokepointIndex` 与 `riskRadarSnapshot`）。

## 快速开始

`npm run fetch:data` 默认同步已发布的 v1.4.0 数据。下载器核对每个内容文件的 SHA-256，通过后才替换本地数据目录。使用上游本地构建联调时，可通过 `SUPPLY_REF_DIR=../supply-network-reference/dist` 指向其构建目录。

```bash
# 1. 同步参考数据到 data/supply-network-reference/
npm run fetch:data

# 2. 编译版本化多式联运图谱到 var/compiled/（可选，仓库自带基线图谱）
npm run build:graph

# 3. 批量预计算业务队列并生成咽喉倒排与兼容快照
npm run precompute

# 4. 启动 HTTP 服务与可视化评估台 (默认 http://127.0.0.1:4180)
npm start

# 5. 运行单元测试与接口集成测试
npm test
```

## 后台服务与内网更新

通过 [scripts/service.sh](scripts/service.sh) 管理后台服务（默认监听 `0.0.0.0:4180`）：

```bash
npm run service:start         # 启动后台服务
npm run service:stop          # 停止后台服务
npm run service:restart       # 普通重启（保留已有 SQLite 缓存，适合前端或非算法调整）
npm run service:rebuild       # 停服 -> 清空 SQLite 缓存 -> 重新 precompute -> 启动（适合路由/成本算法更新）
npm run service:update        # 先在线拉取最新版 core,topology 参考数据，再执行 rebuild（适合远程数据更新与内网升级）
npm run service:update:graph  # 先在线拉取最新版全量数据并重编译图谱，再执行 rebuild（适合上游拓扑/原始图谱更新）
npm run service:status        # 查看进程与 /health 状态
npm run service:logs          # 查看最近日志
```

`data/compiled/` 保存 Git 追踪的基线，`var/compiled/` 保存 Git 忽略的运行时产物。前台和后台服务都优先加载运行时图谱及其清单。没有运行时图谱时，使用仓库基线图谱，预计算快照也可回退到基线。服务只使用 `graphVersion` 与当前图谱一致的快照。

`service:rebuild` 和 `service:update` 沿用当前图谱。`service:update:graph` 生成运行时图谱，后续普通更新和重启继续使用它。要切回随 Git 更新的基线图谱，先移走 `var/compiled/graph.json` 和 `var/compiled/manifest.json`，再执行 `npm run service:rebuild`。

发布时如需有意更新 Git 基线，依次执行 `npm run build:graph -- --baseline` 和 `npm run precompute -- --baseline`。

### 服务日志与轮转

后台服务的标准输出和错误输出汇入 `var/multimodal-router.log`，包含启停、HTTP 访问和服务错误。访问日志记录 UTC 接收时间、请求方法、路径、状态码和服务端总耗时，省略查询参数与请求体。

默认日志达到 10 MiB 时轮转，保留 5 份历史文件，`.1` 是最新的一份。可在启动或重启时通过 `SERVICE_LOG_MAX_BYTES` 和 `SERVICE_LOG_ARCHIVES` 调整。使用 `npm run service:logs -- -f` 持续查看当前日志，会跟随轮转切换到新文件。

`/v1/routes` 和 `/v1/routes/compare` 的访问日志还包含读取和解析入参耗时（`readMs`）以及校验耗时（`validationMs`）。如果客户端等待很久而服务端耗时很短，可按请求时间对照客户端的 DNS、连接和首字节计时。

前台直接运行 `npm start` 时，服务日志输出到终端。由 systemd 或容器启动时，可由对应的运行环境管理日志保留。

### 企业内网 / HTTPS 代理更新

`data/compiled/graph.json` 已随仓库提交，内网仅运行服务与 `precompute`（不跑 `build:graph`）时，推荐使用 `service:update`，它会在不停服的情况下先同步 `core,topology` 轻量分包（约 240 KB），校验通过后再自动完成停服、清缓存、预计算与启动：

```bash
git pull origin main
npm run service:update
```

- `service:update` 与 `fetch:data` 均已内置 `NODE_USE_ENV_PROXY=1`，会自动读取内网的 `HTTP_PROXY` / `HTTPS_PROXY`。
- `service:update` 默认自动解析 `supply-network-reference` 远程**最新 Release 版本**（`latest`）；若需锁定特定版本、强制重拉或同步额外分包，可通过参数透传：
  ```bash
  npm run service:update -- --version v1.4.0 --force
  ```
- 若需要连同原始地理数据一起拉取并在本地重编译 `var/compiled/graph.json`：
  ```bash
  npm run service:update:graph
  ```
- 若内网代理网关使用企业自签证书，优先在拉取/更新命令前指定企业根证书：
  ```bash
  NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem npm run service:update
  ```
  临时单次拉取也可先关闭 TLS 校验仅拉取最新版数据，再单独执行 `service:rebuild`（不要将 `NODE_TLS_REJECT_UNAUTHORIZED=0` 写入全局环境变量或带入常驻服务）：
  ```bash
  NODE_TLS_REJECT_UNAUTHORIZED=0 npm run fetch:data -- --latest --packs core,topology
  npm run service:rebuild
  ```

## 文档索引

- **算法与架构设计**：[docs/ALGORITHM.md](docs/ALGORITHM.md)（分模态寻路算法、成本/时效评分公式、WorldMonitor 缓存模式与维护指南）
- **HTTP API 文档**：[docs/API.md](docs/API.md)（由 [public/api-docs-data.js](public/api-docs-data.js) 通过 `npm run docs:api` 自动生成，与前端「API 说明」弹窗共用同一数据源并保持同步）

## HTTP API

首页顶部的「API 说明」提供全部 HTTP 接口的请求/响应字段文档、在线试调（Try-it-out）、JSON/cURL 复制、可搜索参数词表以及编码/缓存/状态码接入规范。

- `GET /health` — 服务健康状态、图谱版本、航线快照日期、构建统计与缓存命中率
- `GET /v1/nodes?q=...&type=...&limit=...` — 节点搜索与自动补全
- `GET /v1/graph/nodes` — 全量带坐标图谱节点列表
- `GET /v1/graph/links` — 全量海运航段与陆铁走廊坐标连线
- `GET /v1/chokepoints` — 规范咽喉与空域列表（附带预计算受影响线路数）
- `GET / POST /v1/routes` — 多式联运多路径计算，支持通过 `via` 指定有序中转点（如 `from=CNSZX&via=TRMER&to=AEDXB&avoid=CP_HORMUZ`）
- `GET / POST /v1/routes/compare` — 基线 vs 咽喉受阻对比分析（返回 `affected`, `alternatives`, `landSubstitutions`, `impactSummary` 及 `deltaDays` / `costMultiplier`）
- `POST /v1/precompute` — 触发指定 OD 与场景批量预热
- `GET /v1/snapshots/risk-radar` — 导出与 `supply-chain-risk-radar/network.mjs` 兼容的 `{ nodes, lanes, meta }` 快照
