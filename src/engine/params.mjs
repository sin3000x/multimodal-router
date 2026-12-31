// Single source of truth for multimodal cost/time estimation parameters.
//
// Only business-facing cost/time parameters are exposed via GET /v1/model/params
// and accepted as per-request overrides (`params` in /v1/routes and /v1/routes/compare).
// Search/pruning thresholds remain internal in SEARCH_PARAMS.
//
// Keys are dotted paths into DEFAULT_COST_PARAMS.

export const MODEL_VERSION = '2026.12-params-3';

export const PARAM_GROUPS = [
  {
    id: 'mode',
    section: 'cost',
    label: '运输方式参数',
    description:
      '海运、空运、铁路、公路的平均速度、起止固定作业时间与单位成本。干线时效 = 里程 ÷ 速度 ÷ 24 + 固定作业天数；成本 = 里程/1000 × 每千公里成本 + 基础成本。',
  },
  {
    id: 'border',
    section: 'cost',
    label: '跨境清关（陆路）',
    description:
      '仅在公路或集疏港短驳跨越国境时按口岸类型额外叠加；海运/空运进出口清关已含在各自港/机天数内，不重复计算。',
  },
  {
    id: 'transfer',
    section: 'cost',
    label: '联运换装',
    description:
      '不同运输方式衔接（如海转空、陆转海、铁转公）及空运枢纽中转时叠加的换装天数与成本。',
  },
];

const MODE_LABELS = { sea: '海运', air: '空运', rail: '铁路', road: '公路' };

// [key, label, unit, default, min, max, description]
const COST_DEFS = [
  // ---- mode profiles (16 params)
  ...[
    ['sea', 35, 3.5, 1.0, 1.5, '约 19 节的集装箱班轮平均航速', '港务与清关天数', '起运港与目的港装卸、查验及进出口清关（估算）'],
    ['air', 820, 1.2, 14.0, 4.0, '货机巡航平均速度', '货站与清关天数', '货站收货、打板、安检及进出口清关（估算）'],
    ['rail', 45, 2.5, 3.2, 2.0, '含口岸与换轨的班列平均旅行速度', '场站作业天数', '班列集结、装卸与换轨作业（估算）'],
    ['road', 55, 0.35, 4.5, 0.4, '干线卡车平均速度', '装卸作业天数', '发车装卸与短驳操作，不含跨国口岸清关（估算）'],
  ].flatMap(([mode, speed, dwell, per1000, base, note, dwellLabel, dwellNote]) => [
    [`mode.${mode}.speedKmh`, `${MODE_LABELS[mode]}平均速度`, 'km/h', speed, 1, 2000, note],
    [`mode.${mode}.fixedDwellDays`, `${MODE_LABELS[mode]}${dwellLabel}`, '天', dwell, 0, 30, dwellNote],
    [`mode.${mode}.costPer1000Km`, `${MODE_LABELS[mode]}每千公里成本`, '成本指数', per1000, 0, 100, '成本指数为相对值（非货币），用于方案横向比较'],
    [`mode.${mode}.baseCost`, `${MODE_LABELS[mode]}基础成本`, '成本指数', base, 0, 100, '每条该模态干线航段固定叠加的成本'],
  ]),

  // ---- land border customs friction (6 params)
  ...[
    ['cnhk', '深港（CN↔HK）', 0.35, 0.4],
    ['gcc', '海合会内部（GCC）', 0.65, 0.85],
    ['default', '常规跨国陆路口岸', 1.15, 1.45],
  ].flatMap(([id, label, days, cost]) => [
    [`border.${id}.days`, `${label}清关天数`, '天', days, 0, 30, ''],
    [`border.${id}.cost`, `${label}清关成本`, '成本指数', cost, 0, 50, ''],
  ]),

  // ---- multimodal transfer (2 params)
  ['transfer.dwellDays', '联运换装天数', '天', 0.8, 0, 10, '不同运输方式衔接（如海↔空、陆↔海）或空运枢纽中转的等待时间'],
  ['transfer.costIndex', '联运换装成本', '成本指数', 1.5, 0, 50, '不同运输方式衔接或空运枢纽中转的固定成本'],
];

// Internal candidate-search and pruning thresholds (not exposed to /v1/model/params or UI).
const SEARCH_DEFS = [
  ['seaSearch.originGatewayRadiusKm', 180],
  ['seaSearch.destGatewayRadiusKm', 220],
  ['seaSearch.originGatewayLimit', 2],
  ['seaSearch.destGatewayLimit', 4],
  ['seaSearch.roadCircuity', 1.25],
  ['seaSearch.remoteAlternateKm', 60],
  ['seaSearch.corridorMaxKm', 2400],
  ['seaSearch.landlockedFallbackKm', 900],
  ['seaSearch.detourMaxRatio', 2.4],
  ['seaSearch.primaryDistanceBand', 1.15],
  ['seaSearch.primaryBandDays', 1.5],
  ['seaSearch.metroDedupeKm', 150],
  ['airSearch.originGatewayRadiusKm', 200],
  ['airSearch.destGatewayRadiusKm', 220],
  ['airSearch.maxDirectKm', 13500],
  ['airSearch.techStopMinKm', 8500],
  ['airSearch.techStopMaxDetour', 1.28],
  ['airSearch.hubMinRouteCount', 25],
  ['airSearch.hubMinLegKm', 350],
  ['airSearch.hubMaxDetour', 1.55],
  ['airSearch.ultraLongKm', 12000],
  ['airSearch.hubMaxDetourUltraLong', 1.75],
  ['airSearch.maxOneStopHubs', 3],
  ['airSearch.hubMinSpacingKm', 400],
  ['airSearch.twoStopHubMinRouteCount', 30],
  ['airSearch.twoStopMaxDetour', 1.85],
  ['airSearch.primaryBandDays', 0.35],
  ['seaAirSearch.minDirectKm', 800],
  ['seaAirSearch.minLegKm', 500],
  ['seaAirSearch.prefilterDetour', 1.65],
  ['seaAirSearch.maxActualDetourRatio', 2.0],
  ['seaAirSearch.minSeaKm', 2000],
  ['seaAirSearch.minSeaShare', 0.25],
  ['landSearch.maxAlternatives', 4],
  ['landSearch.trunkEdgePenalty', 1.35],
  ['landSearch.borderEdgePenalty', 2.6],
  ['landSearch.sameCountryRoadMaxKm', 6000],
  ['landSearch.crossBorderRoadMaxKm', 5000],
  ['landSearch.shortHaulKm', 350],
  ['landSearch.primaryBandDays', 2.5],
  ['viaSearch.segmentCandidatesPerMode', 2],
];

export const PARAM_DEFS = COST_DEFS.map(([key, label, unit, value, min, max, description]) => ({
  key,
  group: key.split('.')[0],
  label,
  unit,
  default: value,
  min,
  max,
  adjustable: true,
  description,
}));

const DEF_BY_KEY = new Map(PARAM_DEFS.map((def) => [def.key, def]));

function setPath(target, key, value) {
  const parts = key.split('.');
  let cursor = target;
  for (const part of parts.slice(0, -1)) cursor = cursor[part] ??= {};
  cursor[parts.at(-1)] = value;
}

function deepFreeze(obj) {
  for (const value of Object.values(obj)) if (value && typeof value === 'object') deepFreeze(value);
  return Object.freeze(obj);
}

function build(defs) {
  const out = {};
  for (const def of defs) setPath(out, def.key, def.default);
  return deepFreeze(out);
}

export const DEFAULT_COST_PARAMS = build(PARAM_DEFS);
export const SEARCH_PARAMS = build(SEARCH_DEFS.map(([key, value]) => ({ key, default: value })));

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * Validate a flat `{ "mode.sea.speedKmh": 30 }` override map.
 * Returns the canonical (sorted, non-default only) override object.
 */
export function normalizeParamOverrides(raw) {
  if (raw === undefined) return {};
  let input = raw;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { throw badRequest('"params" must be a JSON object'); }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('"params" must be an object');
  const out = {};
  for (const key of Object.keys(input).sort()) {
    const def = DEF_BY_KEY.get(key);
    if (!def) throw badRequest(`Unknown parameter: ${key}`);
    const value = input[key];
    if (!Number.isFinite(value)) throw badRequest(`Parameter ${key} must be a finite number`);
    if (value < def.min || value > def.max) {
      throw badRequest(`Parameter ${key} must be between ${def.min} and ${def.max}`);
    }
    if (value !== def.default) out[key] = value;
  }
  return out;
}

/** Validate and merge overrides into a full cost-parameter tree. */
export function resolveCostParams(raw) {
  const overrides = normalizeParamOverrides(raw);
  const keys = Object.keys(overrides);
  if (!keys.length) return DEFAULT_COST_PARAMS;
  const tree = structuredClone(DEFAULT_COST_PARAMS);
  for (const key of keys) setPath(tree, key, overrides[key]);
  return deepFreeze(tree);
}

/** Payload for GET /v1/model/params. */
export function describeParams() {
  return {
    modelVersion: MODEL_VERSION,
    costUnit: '成本指数为相对估算值（非货币），仅用于方案横向对比；实际时效与费用以 LSP 及清关资源确认为准',
    groups: PARAM_GROUPS.map((group) => ({
      ...group,
      params: PARAM_DEFS.filter((def) => def.group === group.id),
    })),
    formulas: [
      {
        id: 'trunk',
        label: '干线航段',
        days: '里程 ÷ 速度 ÷ 24 + 固定作业天数（普通空运中转用换装天数）',
        cost: '里程/1000 × 每千公里成本 + 基础成本（普通空运中转用换装成本）',
      },
      {
        id: 'drayage',
        label: '短驳与口岸',
        days: '里程 ÷ 公路速度 ÷ 24 + 公路装卸作业天数 + 跨境清关天数（海空换装段用联运换装天数）',
        cost: '里程/1000 × 公路每千公里成本 + 公路基础成本 + 跨境清关成本',
      },
      {
        id: 'route',
        label: '方案合计',
        days: 'Σ 各航段天数（+ 途经点换装天数）',
        cost: 'Σ 各航段成本（+ 途经点换装成本）',
      },
    ],
  };
}
