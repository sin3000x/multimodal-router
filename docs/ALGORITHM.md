# 算法与架构设计

本文档说明 Multimodal Router 的离线图谱编译、分模态寻路引擎、成本/时效评分模型及双层缓存机制。

## 1. 离线图谱编译 (`scripts/build-graph.mjs`)

构建期将多源公开数据与精选配置编译为版本化的单文件图谱 `var/compiled/graph.json`（含确定性 SHA-256 指纹 `graphVersion`）。仓库随附的基线图谱位于 `data/compiled/graph.json`。

1. **海运航道图 (`marnet`)**：解析 `marnet_searoute.geojson`，切分交叉口并保留 13 个咽喉标识，形成全联通无向图（`6,706` 顶点 / `12,956` 边）。
2. **港口三级分层 (`portTier: 1 | 2 | 3`)**：
   - **Tier 1**：全球远洋干线母港（如 `CNYTN`、`CNSHK`、`AEJEA`、`SAJED`、`SADMM`、`EGPSD`、`DJJIB`、`NLRTM`、`ZADUR`）。
   - **Tier 2**：区域枢纽及战略绕行港（如 `AEKLF`、`AEFJR`、`OMSOH`、`OMSLL`、`QAHMD`、`KEMBA`、`TZDAR`）。
   - **Tier 3**：普通支线与散货港。
3. **全球干线公路图 (`roadnet`)**：
   - 基于 Natural Earth `ne_10m_roads.geojson`，过滤轮渡与在建路段，并对北美/欧洲做分级密度裁剪。
   - 对孤立端点做 `<= 3.5 km` 陆地微断头焊接（`!crossesOpenSea`），随后进行同国别二度节点拓扑缩并、折点抽稀与 BFS 连通分量编号（`comp`），压缩为 `20,045` 顶点 / `27,368` 边（约 3~4 MB）。
   - 为所有非国家/非通道节点预计算陆路吸附点 `roadVertexId` 与 `roadSnapKm`。
4. **全球航线与全货机网 (`airnet`)**：
   - 基于 `airline_routes.json`（按 IATA 三字码）并叠加欧亚/跨太平洋（经 `ANC`）/中东非全货机干线，生成 `28,323` 条航线边及各机场航线密度 `routeCount`。构建时按参考仓来源清单校验航线快照的 SHA-256，并在 `meta.airline_routes` 记录固定提交、SHA-256、来源日期与本地快照文件时间 `fetchedAt`。
5. **精选陆铁走廊 (`landEdges`)**：
   - 编译 `data/reference/topology/land-corridors.json` 中的 `83` 条战略铁路/公路/渡运走廊，支持 `viaCoords` 沿海与山区折线轨迹。

## 2. 分模态寻路引擎

### 2.1 海运路由 (`src/engine/sea-router.mjs`)
- **网关港口筛选 (`selectGatewayPorts`)**：综合 `isHomePort`（`portGroups.json`）、`portTier`、直连走廊及同国偏好打分排序；通过 `land-mask.mjs`（基于 `countries.geojson` 的 `crossesOpenSea`）与 `roadnet` 连通性/路径距离校验，剔除跨海/切湾的无效公路短驳（如基什岛→迪拜、苏哈尔→马斯喀特直线切湾）。
- **内陆无港城市多跳寻港 (`findCorridorPorts`)**：对坎帕拉、卢萨卡等内陆枢纽，在 `landConnectionsByNode` 上跑限距 Dijkstra（`<= 2,400 km`）自动衔接可达海港。
- **航线搜索与咽喉消融**：在 `marnet` 上跑堆优化 Dijkstra，并对经过的主要咽喉执行消融重算以自动生成绕行备选（如经好望角、东岸港口）。

### 2.2 空运路由 (`src/engine/air-router.mjs`)
- **真实网络约束**：直飞、1 次枢纽中转与 2 次枢纽中转（偏远目的地兜底）均基于 `airnet`。直飞大圆航程上限为 13,500 km。避让名单中的机场、机场所在国家或覆盖机场的空域会筛掉相关航段。
- **空域暴露与绕行估算 (`planAirSegment`)**：按无向机场对缓存名义大圆采样及命中结果，空域按飞行方向首次命中排序。采样间隔最多 100 km，输出的航段 `geometry` 使用名义大圆，点数为 8–120。超过 11,900 km 时，暴露检测使用更多采样点，输出仍最多 120 点。
- **情景加价**：途经用户避让的空域时保留航段。对于默认乌克兰禁飞区，两端同国或任一端点位于区内时免除默认标注。每个触发绕行的空域从 `passages` 和路线 `chokepoints` 中移除，并记录在 `detouredAround`，同时设置 `detourEstimated: true`。用户避让的原因文案为「空域绕飞（估算）」，仅触发默认禁飞区时为「绕飞乌克兰冲突空域」。
- **里程公式**：`distanceKm = 名义大圆距离 × (1 + Σ(detourFactor − 1))`。系数取自参考仓的 `topology/chokepoint-bindings.json`，按航段加法叠加，是可调的启发式估算。返回的名义大圆与计价里程可能不同。
- **技术经停 (`ANC`)**：对 `> 8,500 km` 跨太平洋航线自动评估安克雷奇加油技术经停（`isTechStop: true`）。

### 2.3 陆运与全球公路 (`src/engine/land-router.mjs` & `src/engine/road-router.mjs`)
- **手工走廊 K 最短路**：在 `83` 条精选陆铁走廊上通过迭代边惩罚生成中欧班列、跨里海中间走廊、海湾 GCC 陆桥与东非走廊等方案。
- **零分配 A\* 全球公路 (`road-router.mjs`)**：未命中手工走廊时，先用 `comp` 在 $O(1)$ 时间内跳过跨海/不同大陆起终点，再使用预分配 `TypedArray` 与 `MinHeap` 在 `roadnet` 上跑 A* 搜索（支持威海→大连环渤海绕行等长距离陆路），并自动累计途经国家的边境摩擦惩罚。

### 2.4 海空联运 (`src/engine/sea-air-router.mjs`)
- **默认策略**：`sea-air` 为显式启用模态（默认 `modes: ["sea", "air", "rail", "road"]` 不包含 `sea-air`，需在 `modes` 中显式传入 `sea-air`），以保证既有接口槽位分配与 Risk Radar 快照向后兼容。
- **白名单港机换乘枢纽**：从精选全球海空换装枢纽白名单（如 `DXB/AEJEA`、`SIN/SGSIN`、`HKG/HKHKG`、`LAX/USLAX`、`DOH/QAHMD`、`AMS/NLRTM` 等）中筛选 Tier 1/2 港口与活跃枢纽机场，要求同国、港机距离 `<= SEA_AIR_PORT_AIRPORT_MAX_KM`（`60 km`）且不跨越公海。
- **海段实质门槛与绕行保护**：
  - 最小海段：海运干线里程 `>= SEA_AIR_MIN_SEA_KM`（`2000 km`）且占海空总里程 `>= SEA_AIR_MIN_SEA_SHARE`（`25%`），拦截“短海运 + 长空运”伪联运（如经 `PVG`/`HKG` 的短驳）。
  - 实际里程绕行保护：保留大圆距离粗筛（`<= 1.65`）做快速剪枝，并校验 `(海段总里程 + 空段总里程) / 直线距离 <= SEA_AIR_MAX_ACTUAL_DETOUR_RATIO`（`2.0`）。华东→汉堡经 `DXB` 实测约 `1.82` 为合理真实通道，因此 `2.0` 仅作为宽松上限拦截极端绕行（如 `CNSNZ→KENBO` 经 `IST 2.096`、`CNSHA→ORD` 经 `IST 2.092 / AMS 2.316`），主要筛选由海段占比、夹逼区间与 Pareto 前沿承担。
- **支配过滤（夹逼区间）与 Pareto 分级**：
  - 分别取纯空运、纯海运首条最优路线，要求 `time(纯空运) < time(sea-air) < time(纯海运)` 且 `cost(纯海运) < cost(sea-air) < cost(纯空运)`（纯海运或纯空运缺失时，对应一侧不限制）。
  - 按 `(transitDays, costIndex)` 计算 Pareto 前沿，前沿上的方案标 `primary`，被支配方案标 `alternative`。
- **海空换装**：港机短驳按换装参数计一次。紧接着的首段空运只计里程和飞行时间，后续普通空运中转按换装参数计算。
- **组合与避让**：仅支持最多 1 次海转空换乘（`routeSea(起点→换乘港)` + 港机短驳换装 + `routeAir(换乘机场→终点)`），完整尊重 `avoid` 避让条件并按枢纽去重。

### 2.5 组合搜索与指定路线

[口岸策略](GATEWAYS.md)适用的城市对会分段搜索海运、空运、空海和铁海组合，各自保留时效与成本的 Pareto 前沿。Studio 在返回的候选中按时效或成本排序。预筛和返回数量会限制覆盖范围。

指定 `via` 时按顺序独立求解各段，可用 `segmentModes` 限定每段主运输方式。短驳和铁路走廊内部的渡运仍可出现。任一段无解则整条路线无解。

## 3. 成本、时效与清关模型 (`src/engine/cost-model.mjs`)

[模型参数表](PARAMETERS.md)由 `src/engine/params.mjs` 生成，以下数值均为默认值。各路由读取只读的 `SEARCH_PARAMS`。引擎入口校验扁平 `params` 并合并到默认评分树，`withCostParams` 在同步计算结束或抛错时恢复上层参数。比较请求的基线、避让与途经分段共享同一组参数。

`metrics.breakdown.legs` 逐腿记录时间与成本表达式、参数键及小计。每腿时效和成本各保留两位小数，再汇总为一位小数的天数与两位小数的成本。组合路线按各段已舍入的指标求和，换装独立列项。连续航班共用一次起运作业，时效合并后舍入，显式指定经停机场不改变总价、时效或换装次数。

Studio 的目录预计算与浏览器调参共用 `via-router.mjs` 的 `scoreItinerary`。目录使用维护的停靠点和距离，连续航班按一次起运、多次中转处理。系统路线通过 `segmentIndex` 保留分段边界，附带过境类型、技术经停和海空换装标记，复算时沿用这些信息。目录缺少公路过境详情时按两端国家估算。相同城市对的目录与系统路线可能经过不同站点。

- 技术经停只计飞行里程和时间。普通空运中转按换装参数计费。海空联运在港机短驳时收取换装费用。
- 成本指数仅供横向比较。可用路线仍需业务确认班次、运力、清关和实际报价。

## 4. 缓存与预热

内存 LRU 与 SQLite 共用缓存键，区分图版本、路由版本、口岸配置、请求类型、参数覆盖及完整查询。坐标保留精度，中转点和分段方式保留顺序。使用 `POST /v1/precompute` 预热指定的 routes 查询。
