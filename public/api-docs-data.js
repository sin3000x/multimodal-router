export const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

export const API_GROUPS = [
  { id: 'core', label: '核心计算' },
  { id: 'catalog', label: '词表与图谱' },
  { id: 'ops', label: '快照与运维' },
];

const ROUTE_COMMON_PARAMS = [
  {
    name: 'from',
    type: 'string | object',
    required: true,
    defaultValue: '—',
    desc: '起运地节点。优先使用词表标准 ID（如 CNSNZ、PVG）或参考仓标准 ID（如 city:CNSNZ、port:CNYTN），也支持中英文别名、旧 ID（如 CNSZX、CITY_SZ）或坐标（"114.05,22.54" / {"lon":114.05,"lat":22.54}）。',
  },
  {
    name: 'to',
    type: 'string | object',
    required: true,
    defaultValue: '—',
    desc: '目的地节点，解析规则同 from（如 NLAMS、AEDXB）。',
  },
  {
    name: 'modes',
    type: 'string[] | string',
    required: false,
    defaultValue: '["sea","air","rail","road"]',
    desc: '启用的运输方式。可选值：sea（海运）、air（空运）、sea-air（海空联运，需显式传入，默认不开启以保持默认槽位与快照兼容）、rail（铁路）、road（公路）；GET 请求可用英文逗号分隔。',
  },
  {
    name: 'avoid',
    type: 'string[] | string',
    required: false,
    defaultValue: '[]',
    desc: '需避让的节点、国家、咽喉或空域 ID 列表（如 ["NLRTM", "CP_SUEZ", "AS_RUSSIA"]）。避让机场、机场所在国家或覆盖机场的空域会筛掉相关空运航段。GET 请求可用英文逗号分隔。',
  },
  {
    name: 'maxRoutes',
    type: 'number',
    required: false,
    defaultValue: '8',
    desc: '返回路径数量上限，有效范围 1–24（各运输方式轮询交叉选取以保留多样性）。',
  },
  {
    name: 'includeGeometry',
    type: 'boolean',
    required: false,
    defaultValue: 'false',
    desc: '是否在分段 legs 中返回完整经纬度折线坐标数组 geometry（用于地图渲染，开启会增加响应体积）。',
  },
  {
    name: 'params', type: 'object', required: false, defaultValue: '{}',
    desc: '本次请求的评分参数，如 {"mode.sea.speedKmh":25}。GET 用 URL 编码的 JSON 对象。比较接口对基线、绕行和途经方案统一生效。未知键、只读键、非数字、越界或可靠度下限高于上限返回 400。',
  },
];

const VIA_PARAM = {
  name: 'via',
  type: 'string | object | (string | object)[]',
  required: false,
  defaultValue: '[]',
  desc: '按顺序指定中转点，解析规则同 from，未知节点返回 400。POST 可传单个节点或数组。GET 可用逗号分隔节点 ID，也可重复传 via。坐标可在 POST 数组中单独作为一项，或在 GET 中单独使用一个 via 参数。全程每段均使用同一组 modes 独立选路，并应用相同 avoid。传入国家代码时，via 的公路和铁路分段避开该国陆路范围。',
};

export const API_ENDPOINTS = [
  {
    id: 'routes',
    group: 'core',
    method: 'POST',
    methods: ['POST', 'GET'],
    path: '/v1/routes',
    title: '路径计算',
    summary: '根据起终点、运输方式和避让条件，计算多式联运候选路径与时效/里程/成本指标。',
    note: '可用 `/v1/routes?from=CNSZX&via=TRMER&to=AEDXB&avoid=CP_HORMUZ` 计算经梅尔辛的方案。若某段无满足条件的路径，整条途经方案为空。',
    params: [...ROUTE_COMMON_PARAMS, VIA_PARAM],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前编译图谱的确定性 SHA-256 指纹版本。' },
      { name: 'origin / destination', type: 'object', desc: '归一化后的起终点信息（含 id、type、code、codeStandard、name_zh、name_en、lon、lat）。' },
      { name: 'straightLineKm', type: 'number', desc: '起终点间大圆直线距离（公里）。' },
      { name: 'avoid', type: 'string[]', desc: '本次生效的避让 ID 列表。' },
      { name: 'via', type: 'string[]', desc: '指定中转时返回，按请求顺序列出归一化节点 ID。' },
      { name: 'countsByMode', type: 'object', desc: '各运输方式命中的候选路径数量。指定 via 时还包含实际拼接出的运输组合。' },
      { name: 'routes[]', type: 'object[]', desc: '候选路径列表，每条含 routeId、mode、modeLabel、likelihood、originGateway、destGateway、可选 viaHub / detourReason / detourEstimated / detouredAround、chokepoints[]、nodeSequence[]、waypoints[]、legs[]（各分段含独立 leg.mode 供地图按分段着色）、metrics（含 distanceKm、transitDays、costIndex、transferCount（仅统计非短驳主干段中转次数，起终点 drayage 不计入中转））、signature。' },
      { name: 'routes[].legs[]（空运）', type: 'object[]', desc: 'passages 按飞行方向列出名义大圆首次命中的暴露空域。用于绕行估算的空域见 detouredAround，且从 passages 和路线 chokepoints 中移除。detourEstimated 为 true 时，geometry 仍是名义大圆，distanceKm 已含各空域绕行系数的加法叠加。' },
      { name: 'routes[].segments / transfers', type: 'object[]', desc: '指定 via 时返回各段的 from、to、mode、metrics、legs，以及换装点、前后运输方式和换装参数。总时效和成本为各段与换装之和。组合 mode 按运输顺序命名，如 sea-land，公路和铁路的具体方式见 segments[].mode。' },
      { name: 'metrics.breakdown', type: 'object', desc: '每条路线含 legs[]。每腿含 from、to、mode、kind、distanceKm、days[]、cost[] 和 subtotal。条目含 label、value、expr、params。途经方案另含分段舍入差 roundingDays 和换装腿。' },
      { name: 'meta.modelVersion', type: 'string', desc: '评分与寻路参数版本。' },
      { name: 'meta.overrides', type: 'object', desc: '实际覆盖的参数，省略与默认值相同的项，按键排序后参与缓存。' },
      { name: 'meta.cache', type: 'object', desc: '缓存命中信息：hit（布尔）、layer（memory / sqlite / inflight / miss）、key（SHA-256 缓存键）。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      origin: { id: 'CNSNZ', refId: 'city:CNSNZ', type: 'city', code: 'CNSNZ', codeStandard: 'UN/LOCODE', name_zh: '深圳', name_en: 'Shenzhen', lon: 114.0579, lat: 22.5431 },
      destination: { id: 'NLAMS', type: 'city', code: 'NLAMS', codeStandard: 'UN/LOCODE', name_zh: '阿姆斯特丹', name_en: 'Amsterdam', lon: 4.9041, lat: 52.3676 },
      straightLineKm: 9162.4,
      avoid: [],
      countsByMode: { sea: 2, air: 2, rail: 2, road: 0, local: 0 },
      routes: [
        {
          routeId: 'CNSNZ>NLAMS|sea|1',
          mode: 'sea',
          modeLabel: '海运',
          likelihood: 'primary',
          originGateway: { id: 'CNYTN', name: '盐田港', code: 'CNYTN' },
          destGateway: { id: 'NLRTM', name: '鹿特丹港', code: 'NLRTM' },
          chokepoints: [{ id: 'CP_MALACCA', name_zh: '马六甲海峡', name_en: 'Malacca Strait', major: true }],
          metrics: { distanceKm: 18520.4, transitDays: 31.2, costIndex: 1.0 },
        },
      ],
      meta: { modelVersion: '2026.12-params-2', overrides: {}, cache: { hit: true, layer: 'memory', key: 'e7a1...' } },
    },
  },
  {
    id: 'compare',
    group: 'core',
    method: 'POST',
    methods: ['POST', 'GET'],
    path: '/v1/routes/compare',
    title: '绕行对比',
    summary: '对比无阻断基线路径与指定节点、咽喉或空域受阻后的绕行及陆路替代方案，量化时效与成本影响。',
    note: '基线与引擎自带绕行组各计算最多 12 条路径后按 maxRoutes 截断。传入 via 时，同一响应还会返回在相同避让条件下经指定中转点计算的 viaRoutes。',
    params: [
      ...ROUTE_COMMON_PARAMS.slice(0, 3),
      {
        name: 'avoid',
        type: 'string[] | string',
        required: false,
        defaultValue: '[]',
        desc: '需避让的节点、国家、咽喉或空域 ID 列表（如 ["NLRTM", "CP_SUEZ"]）。基线组按空列表计算，绕行组按此列表计算。空运使用与路径计算相同的避让规则。',
      },
      ...ROUTE_COMMON_PARAMS.slice(4),
      VIA_PARAM,
    ],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'origin / destination', type: 'object', desc: '归一化后的起终点对象。' },
      { name: 'avoid', type: 'string[]', desc: '去重后的生效避让 ID 列表。' },
      { name: 'baseline[]', type: 'object[]', desc: '无阻断情况下的基线路径列表（按 maxRoutes 截断）。' },
      { name: 'affected[]', type: 'object[]', desc: '基线路径中经由避让节点、咽喉或空域（含耦合通道）的受影响路径。' },
      { name: 'alternatives[]', type: 'object[]', desc: '绕行后的海运/空运备选方案，附加 deltaDays（天数变化）与 costMultiplier（成本倍率）。' },
      { name: 'landSubstitutions[]', type: 'object[]', desc: '铁路/公路等陆路替代方案，同样附加 deltaDays 与 costMultiplier。' },
      { name: 'via / viaRoutes[]', type: 'string[] / object[]', desc: '指定 via 时返回归一化的中转点和按避让条件计算的途经方案，供与 alternatives、landSubstitutions 并列对比。' },
      { name: 'impactSummary', type: 'object', desc: '影响汇总：affectedBaselineRoutes、totalBaselineRoutes、seaCutOff、seaDetoured、survivingSeaCount、bestAlternativeDays、bestLandDays。' },
      { name: 'metrics.breakdown', type: 'object', desc: '每条路线含 legs[]。每腿含 from、to、mode、kind、distanceKm、days[]、cost[] 和 subtotal。条目含 label、value、expr、params。途经方案另含分段舍入差 roundingDays 和换装腿。' },
      { name: 'meta.modelVersion', type: 'string', desc: '评分与寻路参数版本。' },
      { name: 'meta.overrides', type: 'object', desc: '实际覆盖的参数，省略与默认值相同的项，按键排序后参与缓存。' },
      { name: 'meta.cache', type: 'object', desc: '缓存命中信息。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      avoid: ['CP_SUEZ'],
      baseline: [{ routeId: 'CNSNZ>NLAMS|sea|1', mode: 'sea', metrics: { distanceKm: 18520.4, transitDays: 31.2, costIndex: 1.0 } }],
      affected: [{ routeId: 'CNSNZ>NLAMS|sea|1', mode: 'sea' }],
      alternatives: [{ routeId: 'CNSNZ>NLAMS|sea|1', mode: 'sea', deltaDays: 7.4, costMultiplier: 1.24 }],
      landSubstitutions: [{ routeId: 'CNSNZ>NLAMS|rail|2', mode: 'rail', deltaDays: -11.2, costMultiplier: 2.35 }],
      impactSummary: {
        affectedBaselineRoutes: 1,
        totalBaselineRoutes: 6,
        seaCutOff: false,
        seaDetoured: true,
        survivingSeaCount: 1,
        bestAlternativeDays: 38.6,
        bestLandDays: 20.0,
      },
      meta: { modelVersion: '2026.12-params-2', overrides: {}, cache: { hit: false, layer: 'miss', key: 'a41d...' } },
    },
  },
  {
    id: 'modelParams',
    group: 'core',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/model/params',
    title: '模型参数',
    summary: '查询可调估算参数与计算公式（运输方式、跨境清关与联运换装）。示例仅展示部分字段。',
    params: [],
    responseFields: [
      { name: 'modelVersion', type: 'string', desc: '模型版本。' },
      { name: 'costUnit', type: 'string', desc: '成本指数为相对估算值，非货币，实际以 LSP 及清关资源确认为准。' },
      { name: 'groups[]', type: 'object[]', desc: '分组含 id、section、label、description 和 params[]。参数含 key、group、label、unit、default、description、adjustable、min 和 max（含端点）。' },
      { name: 'formulas[]', type: 'object[]', desc: '干线、短驳与口岸、方案合计公式。' },
    ],
    responseSample: {
      modelVersion: '2026.12-params-2',
      groups: [{ id: 'mode', params: [{ key: 'mode.sea.speedKmh', default: 35, adjustable: true, min: 1, max: 2000 }] }],
    },
  },
  {
    id: 'precompute',
    group: 'core',
    method: 'POST',
    methods: ['POST'],
    path: '/v1/precompute',
    title: '批量预热',
    summary: '批量计算指定 OD 对与避让场景组合并写入双层缓存（内存 LRU + SQLite）。',
    note: 'pairs 省略或为空数组时会触发全部 87 条预置 OD 队列预热；在线试调建议仅传入单组 pairs 以免耗时过长。',
    params: [
      {
        name: 'pairs',
        type: 'Array<{from, to, via?, modes?, avoid?}>',
        required: false,
        defaultValue: '预置 87 条 OD',
        desc: '起终点对数组。每项可指定有序中转点 via，并单独覆盖全局的 modes 与 avoid。',
      },
      {
        name: 'avoidScenarios',
        type: 'string[][]',
        required: false,
        defaultValue: '[[]]',
        desc: '避让场景列表，每项为一组途经节点、咽喉或空域 ID，将与 pairs 做笛卡尔积预热。',
      },
      {
        name: 'modes',
        type: 'string[]',
        required: false,
        defaultValue: '["sea","air","rail","road"]',
        desc: '默认启用的运输方式数组（当单条 pair 未指定 modes 时生效）。',
      },
      {
        name: 'maxRoutes',
        type: 'number',
        required: false,
        defaultValue: '8',
        desc: '每组场景计算的路径上限，范围 1–24。',
      },
      {
        name: 'includeGeometry',
        type: 'boolean',
        required: false,
        defaultValue: 'true',
        desc: '预热缓存时是否一并保存几何坐标（此接口默认 true）。',
      },
    ],
    responseFields: [
      { name: 'ok', type: 'boolean', desc: '是否执行成功。' },
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'warmed', type: 'number', desc: '本次新计算并写入缓存的组合数。' },
      { name: 'cacheHits', type: 'number', desc: '本次直接命中已有缓存的组合数。' },
      { name: 'cache', type: 'object', desc: '当前缓存统计信息（含 memorySize、sqliteEntries、hits/misses 等）。' },
    ],
    responseSample: {
      ok: true,
      graphVersion: '9f3c...',
      warmed: 2,
      cacheHits: 0,
      cache: { memorySize: 12, sqliteEntries: 440, memoryHits: 5, sqliteHits: 2, misses: 2 },
    },
  },
  {
    id: 'nodes',
    group: 'catalog',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/nodes',
    title: '节点搜索',
    summary: '按中英文名称、UN/LOCODE、IATA 三字码、别名或港群前缀检索可路由节点。',
    note: '传入 endpoint=1 时会自动排除咽喉/空域等通道节点，并优先返回起终点友好的中文展示名。',
    params: [
      { name: 'q', type: 'string', required: false, defaultValue: '""', desc: '搜索关键词（如 深圳、Rotterdam、CNSNZ、PVG）。留空则返回精选节点。' },
      { name: 'type', type: 'string', required: false, defaultValue: '""', desc: '节点类型过滤：city、port、airport、rail_hub、rail_border、chokepoint、airspace、sea_area。' },
      { name: 'endpoint', type: 'string', required: false, defaultValue: '""', desc: '传 "1" 时仅返回适合作为起终点的节点（过滤咽喉/空域并启用港群匹配）。' },
      { name: 'limit', type: 'number', required: false, defaultValue: '20', desc: '返回条数上限，范围 1–100。' },
    ],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'nodes[]', type: 'object[]', desc: '匹配节点数组，含 id、type、functions[]、code、codeStandard、name_zh、name_en、country、lon、lat、curated。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      nodes: [
        {
          id: 'CNSNZ',
          refId: 'city:CNSNZ',
          type: 'city',
          functions: ['city'],
          code: 'CNSNZ',
          codeStandard: 'UN/LOCODE',
          name_zh: '深圳',
          name_en: 'Shenzhen',
          country: 'CN',
          lon: 114.0579,
          lat: 22.5431,
          curated: true,
        },
      ],
    },
  },
  {
    id: 'chokepoints',
    group: 'catalog',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/chokepoints',
    title: '咽喉与空域',
    summary: '获取全部规范海运咽喉与受控空域列表，以及预计算队列中的受影响线路统计。',
    params: [],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'chokepoints[]', type: 'object[]', desc: '咽喉/空域列表，含 id、type、name_zh、name_en、lon、lat、major、region、affectedLaneCount、mustExposeLaneCount、totalPaths。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      chokepoints: [
        {
          id: 'CP_SUEZ',
          type: 'chokepoint',
          name_zh: '苏伊士运河',
          name_en: 'Suez Canal',
          lon: 32.34,
          lat: 30.58,
          major: true,
          region: 'Red Sea / Egypt',
          affectedLaneCount: 28,
          mustExposeLaneCount: 19,
          totalPaths: 32,
        },
      ],
    },
  },
  {
    id: 'graphNodes',
    group: 'catalog',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/graph/nodes',
    title: '全量图谱节点',
    summary: '一次性返回图谱内所有带有效坐标的非国家节点及其枢纽/接入元数据，供节点图谱视图与本地词表检索使用。',
    params: [],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'nodes[]', type: 'object[]', desc: '节点数组，含 id、code、codeStandard、type、functions[]、name_zh、name_en、country、region、lon、lat、aliases[]、featured、portTier、airportSize、routeCount、isHub、major、hasMarnet、hasRoadnet、landDegree、affectedLaneCount、firs、polygons、boxes 等字段。' },
      { name: 'nodes[].gatewayType', type: 'string', desc: '可选的图谱口岸类型。water 为精选或主要海运港及跨境渡轮港，air 为图谱中有跨国家或地区航线的机场，land 为已有的公路和铁路口岸节点。该字段用于图谱识别，覆盖范围以现有数据为准。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      nodes: [
        {
          id: 'NLRTM',
          code: 'NLRTM',
          codeStandard: 'UN/LOCODE',
          type: 'port',
          functions: ['port', 'city'],
          gatewayType: 'water',
          name_zh: '鹿特丹港',
          name_en: 'Rotterdam',
          country: 'NL',
          region: 'europe',
          lon: 4.4777,
          lat: 51.9244,
          aliases: ['Rotterdam'],
          featured: true,
          portTier: 1,
          hasMarnet: true,
          hasRoadnet: true,
          landDegree: 0,
        },
      ],
    },
  },
  {
    id: 'graphLinks',
    group: 'catalog',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/graph/links',
    title: '多式联运路网连线',
    summary: '返回图谱中的 MARNET 海运航段、陆铁走廊、全球公路网、航空航线及全球 ICAO FIR 空域边界数据，支持按 layers 参数按需拉取。',
    note: '不传 layers 时默认返回 sea 与 land；全量路网体积较大，建议按图层按需请求并按 graphVersion 做本地缓存。',
    params: [
      { name: 'layers', in: 'query', type: 'string', required: false, default: 'sea,land', desc: '逗号分隔的图层列表，支持 sea、land、road、air、fir。' },
    ],
    responseFields: [
      { name: 'graphVersion', type: 'string', desc: '当前图谱版本。' },
      { name: 'counts', type: 'object', desc: '各图层总数量：{ sea, land, road, air, fir }。' },
      { name: 'sea[]', type: 'object[]', desc: '海运航段数组，每项为 { mode: "sea", coords: [[lon, lat], ...] }。' },
      { name: 'land[]', type: 'object[]', desc: '陆铁连线数组，每项为 { mode, from, to, corridor, distanceKm, coords: [[lon, lat], ...] }。' },
      { name: 'road[]', type: 'object[]', desc: '全球公路网边数组，每项为 { mode: "road", coords: [[lon, lat], ...] }。' },
      { name: 'air[]', type: 'array[]', desc: '航空航线紧凑元组数组，每项为 [fromIata, toIata, freq, crossesRussia]。' },
      { name: 'fir[]', type: 'object[]', desc: '全球 ICAO FIR 空域边界数组，每项为 { id, oceanic, lon, lat, region, polygons }。' },
    ],
    responseSample: {
      graphVersion: '9f3c...',
      counts: { sea: 12954, land: 83, road: 27368, air: 28323 },
      sea: [{ mode: 'sea', coords: [[114.27, 22.57], [114.4, 22.1]] }],
      land: [{ mode: 'rail', from: 'RAIL_SOUTHCHINA', to: 'CNALA', corridor: '中欧班列西通道', distanceKm: 4120, coords: [[114.05, 22.54], [82.58, 45.18]] }],
    },
  },
  {
    id: 'riskRadar',
    group: 'ops',
    method: 'GET',
    methods: ['GET'],
    path: '/v1/snapshots/risk-radar',
    title: 'Risk Radar 快照',
    summary: '导出与 supply-chain-risk-radar/network.mjs 兼容的静态风险雷达网络快照。',
    note: '服务返回与当前图谱匹配的预计算快照。快照缺失时返回 404，可执行 npm run precompute 生成 var/compiled/precomputed.json，再重启服务。',
    params: [],
    responseFields: [
      { name: 'nodes[]', type: 'object[]', desc: '风险雷达兼容节点清单。' },
      { name: 'lanes[]', type: 'object[]', desc: '87 条重点线路 OD 的多方式备选路径及经由咽喉信息。' },
      { name: 'meta', type: 'object', desc: '快照生成时间、图谱版本与统计元数据。' },
    ],
    responseSample: {
      nodes: [{ id: 'CNSNZ', name_zh: '深圳', type: 'city' }],
      lanes: [{ lane_id: 'CNSNZ-NLAMS', origin: 'CNSNZ', destination: 'NLAMS', modes: {} }],
      meta: { graphVersion: '9f3c...', laneCount: 87 },
    },
  },
  {
    id: 'health',
    group: 'ops',
    method: 'GET',
    methods: ['GET'],
    path: '/health',
    title: '健康检查',
    summary: '返回服务存活状态、当前图谱版本、定期航线快照日期、构建节点边统计、预计算快照信息与缓存命中率。',
    params: [],
    responseFields: [
      { name: 'ok', type: 'boolean', desc: '服务是否正常就绪。' },
      { name: 'service', type: 'string', desc: '服务标识（"multimodal-router"）。' },
      { name: 'graphVersion', type: 'string', desc: '当前加载的图谱 SHA-256 版本。' },
      { name: 'builtAt', type: 'string | null', desc: '图谱最近编译时间（ISO 8601）。' },
      { name: 'airnetAsOf', type: 'string | null', desc: '定期航线快照所固定的上游提交 UTC 日期（YYYY-MM-DD）。' },
      { name: 'counts', type: 'object | null', desc: '节点、海运边、全球干线公路边（roadnetEdges）、航线边（airnetEdges）、陆铁走廊边（landEdges）等图谱规模统计。' },
      { name: 'precomputed', type: 'object | null', desc: '预计算快照概览（laneCount、generatedAt）。' },
      { name: 'cache', type: 'object', desc: 'L1 内存与 L2 SQLite 缓存条目数及命中计数。' },
    ],
    responseSample: {
      ok: true,
      service: 'multimodal-router',
      graphVersion: '2b415c91c971',
      builtAt: '2026-11-25T06:45:48.747Z',
      airnetAsOf: '2026-09-25',
      counts: {
        nodesTotal: 6801,
        marnetVertices: 6704,
        marnetEdges: 12954,
        roadnetVertices: 20045,
        roadnetEdges: 27368,
        airnetEdges: 28323,
        landEdges: 83,
      },
      precomputed: { laneCount: 87, generatedAt: '2026-11-25T06:45:55.029Z' },
      cache: { memorySize: 0, sqliteEntries: 1218, memoryHits: 0, sqliteHits: 0, misses: 0 },
    },
  },
];

export const API_ERROR_FORMAT = '{"error": "错误说明"}';

export const API_CONVENTIONS = [
  {
    id: 'protocol',
    title: '基础接入约定',
    items: [
      { label: '编码与格式', text: '所有接口请求与响应均使用 `UTF-8` 编码的 `application/json`。' },
      { label: '跨域支持', text: '内置 `Access-Control-Allow-Origin: *`，支持 `GET`、`POST` 与 `OPTIONS` 预检。' },
      { label: '请求体上限', text: '`POST` JSON Body 最大允许 `256 KB`，超出将返回 `413`。' },
      { label: '双协议传参', text: '`/v1/routes` 与 `/v1/routes/compare` 同时支持 `POST JSON` 与 `GET Query`（数组参数以英文逗号拼接，如 `modes=sea,air`）。' },
    ],
  },
  {
    id: 'node-resolution',
    title: '节点编码规范与解析优先级',
    items: [
      { label: '标准编码', text: '城市与港口复用 5 位 `UN/LOCODE`（如 `CNSNZ`、`NLRTM`），机场复用 3 位 `IATA`（如 `PVG`、`AMS`），咽喉/空域使用语义编码（如 `CP_SUEZ`、`AS_RUSSIA`）；同时兼容 `supply-network-reference` 的 `<kind>:<code>` 格式（如 `city:CNSNZ`、`chokepoint:strait-of-hormuz`）。' },
      { label: '解析顺序', text: '精确 `id`（优先精选节点）→ 参考仓 `refId`（如 `city:CNSNZ`）→ 历史旧 ID（`legacyIds`，如 `CNSZX` / `CITY_SZ` → `CNSNZ`）→ 经纬度字符串（`"114.05,22.54"`）或对象（`{"lon":114.05,"lat":22.54}`）→ `code` → 中英文别名。' },
      { label: '等价归一化', text: '不同别名（如 `"深圳"`、`"city:CNSNZ"`、`"CNSZX"`、`"CITY_SZ"`、`"CNSNZ"`）以及 `avoid` 中的参考仓 ID（如 `"chokepoint:strait-of-hormuz"`）在服务端会被规范化为同一标准 ID 并共享同一缓存键。' },
    ],
  },
  {
    id: 'avoid-rules',
    title: '节点避让、咽喉耦合与空域绕行规则',
    items: [
      { label: '途经节点', text: '可将港口、机场、陆路枢纽或口岸的标准节点 ID 加入 avoid。避让按图谱节点生效，查询起点和终点仍为必经点。' },
      { label: '海运咽喉联动', text: '避让 `CP_SUEZ`（苏伊士运河）或 `CP_BAB`（曼德海峡）时，系统会自动联动阻断耦合航段，模拟经好望角（`CP_CAPE`）或港口陆桥接驳的真实绕行。' },
      { label: '空域穿行与真实航网', text: '真实航线网（`airnet`）与全货机干线决定空运连通性。途经 `AS_RUSSIA`、`AS_MIDEAST`、`AS_GULF` 等用户避让空域时保留航班，并用可调系数估算里程，标注「空域绕飞（估算）」。默认乌克兰禁飞区同样按系数估算，两端同国或任一端点位于区内时免除默认标注。' },
      { label: '陆路连通、港口分级与跨国清关', text: '海运选港按 `portTier`（1/2/3 级）排序并用 `land-mask` + `roadnet` 过滤隔海短驳；跨国公路/短驳自动叠加边境清关耗时与成本（`borderPenalty`）；手工走廊未覆盖的同大陆 OD 由全球干线公路网 A* 自动绕行。' },
      { label: '北极航线', text: '默认不启用北极通道，仅在显式允许时参与寻路。' },
    ],
  },
  {
    id: 'cache',
    title: '双层缓存与图谱版本',
    items: [
      { label: '三级命中链', text: 'L1 内存 LRU（默认上限 2,000 条）→ L2 SQLite 持久化（`var/route-cache.sqlite`）→ Single-Flight 并发去重。' },
      { label: '响应元信息', text: '`meta.cache` 返回 `hit`、`layer`（`memory` / `sqlite` / `inflight` / `miss`）与 `key`。' },
      { label: '版本隔离', text: '缓存键绑定编译指纹 `graphVersion`、路由版本 `ROUTING_VERSION` 和有序的 `via` 列表。' },
    ],
  },
];

export const API_STATUS_CODES = [
  { code: '200 OK', meaning: '请求成功', detail: '返回 JSON 响应体。' },
  { code: '204 No Content', meaning: 'CORS 预检通过', detail: 'OPTIONS 预检请求响应，允许跨域调用。' },
  { code: '400 Bad Request', meaning: '参数无效或 JSON 解析失败', detail: '例如缺少 from / to、未知节点 ID、未知运输方式 modes 或请求体非合法 JSON。' },
  { code: '403 Forbidden', meaning: '静态路径越权', detail: '静态资源请求路径超出 public 目录范围。' },
  { code: '404 Not Found', meaning: '接口或快照不存在', detail: '未知路由，或当前图谱没有可用的 /v1/snapshots/risk-radar 快照。' },
  { code: '413 Payload Too Large', meaning: '请求体过大', detail: 'POST JSON 请求体超过 256 KB 上限。' },
  { code: '500 Internal Error', meaning: '服务端异常', detail: '未捕获的内部计算或读写错误。' },
];

export function buildRequestSpec(endpoint, state = {}, origin = 'http://127.0.0.1:4180', methodOverride = null) {
  const method = endpoint.methods.includes(methodOverride) ? methodOverride : endpoint.method;
  const route = state.route ?? {};
  const from = route.from || 'CNSNZ';
  const to = route.to || 'NLAMS';
  const modes = Array.isArray(route.modes) && route.modes.length ? route.modes : ['sea', 'air', 'rail', 'road'];
  const avoid = Array.isArray(route.avoid) ? route.avoid : [];
  const via = Array.isArray(route.via) ? route.via : route.via ? [route.via] : [];
  const maxRoutes = Number(route.maxRoutes ?? 8) || 8;
  const includeGeometry = Boolean(route.includeGeometry);

  const url = new URL(endpoint.path, origin);
  let body = null;

  if (endpoint.id === 'routes' || endpoint.id === 'compare') {
    if (method === 'POST') {
      body = { from, to, modes, avoid, maxRoutes, includeGeometry };
      if (route.params) body.params = route.params;
      if (via.length) body.via = route.via;
    } else {
      if (route.params) url.searchParams.set('params', JSON.stringify(route.params));
      url.searchParams.set('from', from);
      url.searchParams.set('to', to);
      url.searchParams.set('modes', modes.join(','));
      if (avoid.length) url.searchParams.set('avoid', avoid.join(','));
      for (const node of via) {
        url.searchParams.append('via', typeof node === 'object' ? `${node.lon},${node.lat}` : node);
      }
      url.searchParams.set('maxRoutes', String(maxRoutes));
      url.searchParams.set('includeGeometry', String(includeGeometry));
    }
  } else if (endpoint.id === 'precompute') {
    body = {
      pairs: [{ from, to, ...(via.length && { via: route.via }) }],
      avoidScenarios: avoid.length ? [[], avoid] : [[]],
      modes,
      maxRoutes,
      includeGeometry: route.includeGeometry ?? true,
    };
  } else if (endpoint.id === 'nodes') {
    const ns = state.nodeSearch ?? {};
    if (ns.q) url.searchParams.set('q', ns.q);
    if (ns.type) url.searchParams.set('type', ns.type);
    if (ns.endpoint) url.searchParams.set('endpoint', String(ns.endpoint));
    if (ns.limit) url.searchParams.set('limit', String(ns.limit));
  }

  const bodyText = body ? JSON.stringify(body, null, 2) : '';
  const pathWithQuery = `${url.pathname}${url.search}`;
  const curl = body
    ? `curl -X ${method} ${shellQuote(url.href)} -H 'Content-Type: application/json' --data-raw ${shellQuote(bodyText)}`
    : `curl ${shellQuote(url.href)}`;

  return {
    method,
    url: url.href,
    pathWithQuery,
    body,
    bodyText,
    curl,
  };
}
