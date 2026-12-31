# 候选口岸与组合搜索

HTTP 服务启动时加载 [config/gateways.json](../config/gateways.json)，也可通过环境变量 `ROUTER_GATEWAYS_FILE` 指向独立 JSON 文件。配置变更后运行 `npm run service:restart`，不需要重新编图。用 `GET /health` 验证启用状态和口岸数量。设置 `"enabled": false` 可恢复原搜索策略。直接使用模块时传入 `createRouter(graph, { gateways })`，不传配置保持原行为。

## 更换名单

- 默认启用组合搜索，未设置业务名单。省略 `airports` 和 `ports` 或两者均为空数组时，从当前图中选取 `isMajor` 且 functions 包含 airport 或 port 的节点。健康检查中的 gatewaySearch.source 为 isMajor。标签由编图规则决定，不代表实际吞吐量排名。
- 如需指定名单，在配置里同时提供两个 ID 数组，至少一个非空。此时 source 为 list，仅使用指定节点，另一类空数组表示禁止该类口岸。未知节点、类型不符、重复项或非法半径会阻止服务启动。原 26 个口岸仅用于单元测试，审计脚本默认读取服务配置。
- `originCountries` 与 `destinationCountries` 按方向筛选城市对。默认从 CN 或 HK 发往 AE、BH、EG、KW、OM、QA、SA。名单仅限制自动选择的装卸及换装点。航班内部经停、陆路过境和铁路走廊内渡轮保留。其他地区、非城市端点与手工 via 路线保留原有搜索。compare 仍会对其自动基线和受阻路线使用名单。
- `independentPassages` 控制自动算路时曼德与苏伊士是否独立阻断。两者都关闭时显式传入 CP_BAB 和 CP_SUEZ。原始图不变。
- 缓存键包含完整名单和策略。分段缓存按 Router 实例隔离，区分避让、模型参数和几何开关。替换配置后即使图版本相同也不会复用旧策略整单。

## 大型口岸池预筛

只有 isMajor 模式使用以下预筛。按直线公里数从小到大排序，枢纽减 3000、一级港口减 1600、每条航线减 5，仅用于筛选，不参与最终成本和时间。起点分别取最多 5 个机场、5 个港口。目的地按半径分别选最多 24 个机场和港口。跨方式航空中转取最多 12 个机场，距终点不超过 transferKm 加 deliveryKm。目的地和航空中转先按得分取一半名额，再优先补充各国得分最高的口岸。公路接港最多 5 个，允许再经一个同国沿海港口。跨方式海运末端从目的港中取最多 10 个。分拨城市最多 12 个。

候选池不等于穷举。预筛可能漏掉低优先级的可行方案。gatewayStats.truncated 只记录预筛后是否触及分段或组合预算，不能用于证明全局最优。

## 搜索与评分

接驳范围按直线距离预筛，实际分段交给原求解器。起点集货和近端配送使用 accessKm，启用 road 后可使用 deliveryKm 的远端配送。空运或铁路到达后可以在同国 transferKm 内公路接港，再经海运送达，允许一段同国 coastalKm 内的沿海支线。铁路起运允许同国邻近城市接驳。海运可选额外分拨城市，距候选机场 50 km 内、距终点不超过 distributionKm。海空仍使用原有海空求解器并核对所选机场与港口。

运输方式按请求启用。组合搜索要求选中对应干线方式，跨方式换装还需选中 road。比如 air + road + sea 可生成空陆海陆。每段采用原模型评分，按 via 规则累计跨段换装时间和成本。先拒绝重复物理节点，再按干线组合分别保留时间与成本的非支配解。同一组合下，另一个方案两项都不差且至少一项更好时才按劣势淘汰。相同路径与评分另做去重。按运输组合轮换返回，每个组合先取最快、最低成本两端，再补其他前沿方案。maxRoutes 过小时只能返回其中一部分。

- `mode` 兼容原主干分类，`gatewayChain` 区分 sea、air、air-sea、rail-sea，`gatewayPath` 为所选分段边界。完整站点、路线与换装信息见 nodeSequence、legs、transfers。纯陆路和原有 sea-air 不属于新增组合统计。
- `gatewayStats` 给出 segments、cacheHits、generated、loops、dominated（含去重）、frontier 和 truncated。compare 分 baseline 和 disrupted。每次查询最多尝试 maxSegments 个不同分段键，最多评价 maxCandidates 个组合。若 truncated 为真，结果可能受枚举顺序影响。cacheEntries 限制跨请求分段缓存条目数。
- 分段沿用原搜索剪枝，每段最多取 24 个结果。搜索只覆盖上述换装结构。没有验证实时航班、库存、通关、合约运力或几何折返。任务要求强制分拨时，使用 via 指定中转点，配合 segmentModes 指定各段主运输方式。

## 回归与性能

在 Router 根目录运行 `npm test`，再运行以下命令。Studio 目录仅作为独立评测输入，服务运行不依赖它。

```sh
node scripts/audit-gateways.mjs ../supply-resilience-studio/data/mock/catalog/lanes.json var/gateway-audit
```

固定 87 条非主路线、24 对城市，使用全模式、几何开启、最多 12 条结果。核对关键节点、运输组合、好望角绕行所需的好望角及直布罗陀和苏伊士，以及空海和铁海要求的苏伊士。允许机场中转、额外铁路接驳及不同的东南亚海峡。默认场景同时避让霍尔木兹、曼德、苏伊士和中东空域。每条样本记录达到的最远阶段。pruned 行给出一条被支配的实例与同组合最终前沿上的对照，差值只适用于该实例。loop 表示仅找到重复节点的实例。frontier 表示保留但未返回。missing 也可能是避让约束排除。

audit.csv 记录逐条结果，audit.json 另含配置、样本、比较与性能。双海峡场景下比较关闭和开启策略。Cold 为每对城市新建引擎、排除实例构造耗时，FirstPass 允许同批跨城市复用分段，Repeat 为再次执行。HttpCompareMiss 使用空整单缓存起步，跨请求仍可共享分段。HttpCompareHit 重放同一批。HTTP 指标含本机请求、序列化和响应解析。样本按目录顺序串行执行，不能代表并发压测。

### 独立进程首次对比

在 Router 根目录执行 `node scripts/benchmark-cold-compare.mjs > var/cold.csv`，可在命令后、重定向前传入 lanes.json 路径。每个包含备选路线的城市对单独启动 Node 进程、创建空 SQLite 数据库并监听临时本机端口。只发一次双海峡避让的 HTTP 对比，校验整单缓存未命中且搜索预算未截断。计时从服务就绪后的 fetch 开始，含请求、算路、序列化和客户端 JSON 解析，不含 Node 启动、读图和监听。CSV 的摘要排除 meta，便于核对不同版本的完整响应。

海运按图实例、起点航道顶点与实际封锁集合复用 Dijkstra 搜索状态，最多 96 组。公路在没有国家遮罩或边境封锁时按两个吸附顶点和距离上限复用 A* 遍历结果，最多 1024 组。两者都在进程内按需生成，不写磁盘。公路接入距离、边境惩罚、几何与路线评分仍按当前请求计算。
