import { DEFAULT_COST_PARAMS } from './params.mjs';

let current = DEFAULT_COST_PARAMS;

// Synchronous only. Nested calls restore their caller's model even on errors.
export function withCostParams(params, fn) {
  const previous = current;
  current = params;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

const LOCAL_MODE_PROFILE = Object.freeze({
  speedKmh: 40,
  fixedDwellDays: 0.3,
  costPer1000Km: 2.0,
  baseCost: 0.3,
});

const labels = { sea: '海运', air: '空运', road: '公路', rail: '铁路', local: '本地' };
const fixedLabels = { sea: '港务与清关', air: '货站与清关', rail: '场站作业', road: '装卸作业' };
export const MODE_PROFILES = Object.fromEntries([
  ...Object.entries(DEFAULT_COST_PARAMS.mode).map(([mode, profile]) => [mode, { label: labels[mode], ...profile }]),
  ['local', { label: labels.local, ...LOCAL_MODE_PROFILE }],
]);
export const SEA_AIR_TRANSFER_PROFILE = DEFAULT_COST_PARAMS.transfer;
const NO_TRANSFER = { dwellDays: 0, costIndex: 0 };

export function transferProfile(fromMode, toMode) {
  if (!fromMode || !toMode || fromMode === toMode || fromMode === 'local' || toMode === 'local') {
    return NO_TRANSFER;
  }
  return {
    dwellDays: current.transfer.dwellDays,
    costIndex: current.transfer.costIndex,
  };
}

export const GCC_COUNTRIES = new Set(['AE', 'SA', 'QA', 'KW', 'BH', 'OM']);

export function borderPenalty(from, to) {
  if (!from || !to || from === to) return { days: 0, cost: 0, types: [] };
  let type = 'default';
  if ([from, to].sort().join('-') === 'CN-HK') type = 'cnhk';
  else if (GCC_COUNTRIES.has(from) && GCC_COUNTRIES.has(to)) type = 'gcc';
  return { ...current.border[type], types: [type] };
}

const param = (key) => key.split('.').reduce((tree, part) => tree[part], current);

function fixedItem(label, key) {
  const value = param(key);
  return { label, value, expr: String(value), params: [key] };
}

export function transferBreakdown({ fromMode, toMode, dwellDays, costIndex }, name) {
  const hasTransfer = dwellDays !== 0 || costIndex !== 0;
  const daysItem = hasTransfer
    ? fixedItem('联运换装', 'transfer.dwellDays')
    : { label: '联运换装', value: 0, expr: '0', params: [] };
  const costItem = hasTransfer
    ? fixedItem('联运换装', 'transfer.costIndex')
    : { label: '联运换装', value: 0, expr: '0', params: [] };
  return {
    from: name, to: name, kind: 'transfer', mode: `${fromMode}-${toMode}`, distanceKm: 0,
    days: [daysItem], cost: [costItem],
    subtotal: { distanceKm: 0, transitDays: dwellDays, costIndex },
  };
}

const sum = (items) => items.reduce((total, item) => total + item.value, 0);

export function estimateLegMetrics(
  leg,
  {
    isTransfer = false,
    prevMainMode = null,
    isTechStop = false,
    isSeaAirTransfer = false,
    borderTypes = [],
    borderDays = 0,
    borderCost = 0,
  } = {}
) {
  const drayage = leg.kind === 'drayage';
  const isLocal = !drayage && leg.mode === 'local';
  const mode = drayage ? 'road' : (isLocal ? 'local' : (current.mode[leg.mode] ? leg.mode : 'road'));
  const profile = isLocal ? LOCAL_MODE_PROFILE : current.mode[mode];
  const dist = Math.max(0, Number(leg.distanceKm) || 0);
  const speedKey = `mode.${mode}.speedKmh`;
  const rateKey = `mode.${mode}.costPer1000Km`;
  const travel = {
    label: '运输时间',
    value: dist / profile.speedKmh / 24,
    expr: `${dist} km ÷ ${profile.speedKmh} km/h ÷ 24`,
    params: isLocal ? [] : [speedKey],
  };
  const mileage = [{
    label: '里程成本',
    value: (dist / 1000) * profile.costPer1000Km,
    expr: `${dist} km ÷ 1000 × ${profile.costPer1000Km}`,
    params: isLocal ? [] : [rateKey],
  }];

  const dwell = [];
  const fixed = [];
  function addPair(label, daysKey, costKey) {
    dwell.push(fixedItem(label, daysKey));
    fixed.push(fixedItem(label, costKey));
  }
  if (drayage && isSeaAirTransfer) {
    addPair('联运换装', 'transfer.dwellDays', 'transfer.costIndex');
  } else if (drayage) {
    addPair('短驳作业', 'mode.road.fixedDwellDays', 'mode.road.baseCost');
  } else if (isTransfer && isTechStop) {
    // Technical fuel stop: flight time and mileage are already included.
  } else if (isTransfer && mode === 'air') {
    if (prevMainMode === 'air') {
      addPair('空运中转', 'transfer.dwellDays', 'transfer.costIndex');
    }
    // First air leg after sea-air transfer leg already paid transfer.dwellDays/costIndex.
  } else if (isLocal) {
    dwell.push({ label: '本地配送', value: profile.fixedDwellDays, expr: String(profile.fixedDwellDays), params: [] });
    fixed.push({ label: '本地配送', value: profile.baseCost, expr: String(profile.baseCost), params: [] });
  } else {
    addPair(fixedLabels[mode] ?? '固定作业', `mode.${mode}.fixedDwellDays`, `mode.${mode}.baseCost`);
  }

  let days = travel.value + sum(dwell);
  let cost = sum(mileage) + sum(fixed);
  const breakdown = { days: [travel, ...dwell], cost: [...mileage, ...fixed] };
  if ((drayage || mode === 'road') && (borderTypes.length || borderDays || borderCost)) {
    days += borderDays;
    cost += borderCost;
    for (const [field, value] of [['days', borderDays], ['cost', borderCost]]) {
      const params = borderTypes.map((type) => `border.${type}.${field}`);
      breakdown[field].push({ label: '跨境清关', value, expr: params.map(param).join(' + ') || String(value), params });
    }
  }
  return {
    distanceKm: +dist.toFixed(1),
    transitDays: +days.toFixed(2),
    costIndex: +cost.toFixed(2),
    breakdown,
  };
}

// Preserve the information needed to reprice a solved path without searching it again.
export function pricedLegs(legs, options) {
  return legs.map((leg, i) => {
    const opt = options[i] ?? {};
    return {
      ...leg, segmentIndex: 0,
      ...(leg.mode === 'road' && { borderTypes: opt.borderTypes ?? [] }),
      ...(opt.isTechStop && { isTechStop: true }),
      ...(opt.isSeaAirTransfer && { isSeaAirTransfer: true }),
    };
  });
}

export function legPricing(leg, countryOf) {
  if (leg.mode !== 'road') return { isTechStop: leg.isTechStop };
  const borderTypes = leg.borderTypes ?? borderPenalty(countryOf(leg.from), countryOf(leg.to)).types;
  const total = field => borderTypes.reduce((sum, type) => sum + current.border[type][field], 0);
  return { borderTypes, borderDays: total('days'), borderCost: total('cost'), isSeaAirTransfer: leg.isSeaAirTransfer };
}

export function scoreRoute(_primaryMode, legs, { legOptions = [], previousAirDays } = {}) {
  const details = [];
  let totalDist = 0;
  let totalDays = previousAirDays ?? 0;
  let totalCost = 0;
  let mainLegIndex = previousAirDays === undefined ? 0 : 1;
  let prevMainMode = mainLegIndex ? 'air' : null;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const isMain = leg.kind !== 'drayage';
    const isTransfer = isMain && mainLegIndex > 0;
    const prevModeForLeg = prevMainMode;
    if (isMain) {
      mainLegIndex++;
      prevMainMode = leg.mode;
    }
    const opts = legOptions[i] ?? {};
    const m = estimateLegMetrics(leg, { isTransfer, prevMainMode: prevModeForLeg, ...opts });
    const { breakdown, ...subtotal } = m;
    details.push({
      from: leg.fromName || leg.from, to: leg.toName || leg.to,
      mode: leg.mode, kind: leg.kind, distanceKm: m.distanceKm,
      ...breakdown, subtotal,
    });
    totalDist += m.distanceKm;
    totalDays += m.transitDays;
    totalCost += m.costIndex;
  }

  const transferCount = Math.max(0, mainLegIndex - 1);
  const roundedDays = +totalDays.toFixed(1);
  const alreadyCounted = +(previousAirDays ?? 0).toFixed(1);

  return {
    distanceKm: +totalDist.toFixed(1),
    transitDays: +(roundedDays - alreadyCounted).toFixed(1),
    costIndex: +totalCost.toFixed(2),
    transferCount,
    breakdown: { legs: details },
  };
}
