import { resolveCostParams, SEARCH_PARAMS } from './params.mjs';
import { legPricing, scoreRoute, transferBreakdown, transferProfile, withCostParams } from './cost-model.mjs';

export const COORDINATE_PATTERN = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;

export function viaTokens(via) {
  if (Array.isArray(via)) return via;
  if (via == null || via === '') return [];
  if (typeof via !== 'string' || COORDINATE_PATTERN.test(via.trim())) return [via];
  return via.split(',').map((value) => value.trim());
}

const SEGMENT_CANDIDATES_PER_MODE = SEARCH_PARAMS.viaSearch.segmentCandidatesPerMode;
const routeMode = (mode) => mode === 'road' || mode === 'rail' ? 'land' : mode;
const compareOptions = (a, b) => a.days - b.days || a.cost - b.cost;

// Keep the curated primary first for final display. Prefix searches have no such preference.
export function prioritizeExtremes(routes, keepPrimary = false) {
  if (routes.length < 2) return routes;
  const days = r => r.metrics?.transitDays ?? r.days;
  const cost = r => r.metrics?.costIndex ?? r.cost;
  const fastest = routes.reduce((a, b) => days(a) <= days(b) ? a : b);
  const cheapest = routes.reduce((a, b) => cost(a) <= cost(b) ? a : b);
  return [...new Set([...(keepPrimary ? [routes[0]] : []), fastest, cheapest, ...routes])];
}

function segmentCandidates(routes) {
  const sorted = routes.toSorted((a, b) =>
    a.metrics.transitDays - b.metrics.transitDays || a.metrics.costIndex - b.metrics.costIndex
  );
  return Object.values(Object.groupBy(sorted, route => route.mode)).flatMap(group =>
    prioritizeExtremes(group).slice(0, SEGMENT_CANDIDATES_PER_MODE));
}

export function appendSegment(option, route, from, to) {
  const { mode, modeLabel, legs } = route;
  // Carry unrounded time across consecutive flights, even at explicit via stops.
  const previousAirDays = legs[0]?.mode === 'air' ? option?.flightDays : undefined;
  const metrics = previousAirDays === undefined ? route.metrics : scoreRoute(mode, legs, {
    previousAirDays, legOptions: legs.map(leg => legPricing(leg)),
  });
  const flightDays = legs.at(-1)?.mode === 'air'
    ? metrics.breakdown.legs.reduce((sum, leg) => sum + leg.subtotal.transitDays, previousAirDays ?? 0)
    : undefined;
  const trunks = legs.filter((leg) => leg.kind !== 'drayage');
  const entryMode = trunks[0]?.mode ?? mode;
  const exitMode = trunks.at(-1)?.mode ?? mode;
  const transfer = option && transferProfile(option.exitMode, entryMode);
  const changeMode = transfer && option.exitMode !== entryMode;
  const transfers = option ? [...option.transfers] : [];
  if (changeMode) {
    transfers.push({ at: from, fromMode: option.exitMode, toMode: entryMode, ...transfer });
  }
  return {
    routes: [...(option?.routes ?? []), route],
    segments: [...(option?.segments ?? []), { from, to, mode, modeLabel, metrics, legs }],
    transfers,
    boundaries: [...(option?.boundaries ?? []), changeMode ? transfers.at(-1) : null],
    exitMode,
    flightDays,
    days: (option?.days ?? 0) + metrics.transitDays + (transfer?.dwellDays ?? 0),
    cost: (option?.cost ?? 0) + metrics.costIndex + (transfer?.costIndex ?? 0),
  };
}

function viaBreakdown(option, points) {
  const legs = [];
  let roundingDays = 0;
  for (const [i, { metrics }] of option.segments.entries()) {
    const transfer = option.boundaries[i];
    if (transfer) {
      const name = points[i].name_zh || points[i].name_en || points[i].id;
      legs.push(transferBreakdown(transfer, name));
    }
    const segmentLegs = metrics.breakdown.legs;
    legs.push(...segmentLegs);
    roundingDays += metrics.transitDays - segmentLegs.reduce((sum, leg) => sum + leg.subtotal.transitDays, 0);
  }
  return { legs, roundingDays: +roundingDays.toFixed(2) || 0 };
}

export function combineViaRoutes(points, routeSegment, maxRoutes, selectRoutes) {
  if (!(maxRoutes > 0)) return { byMode: {}, routes: [] };
  let options = [null];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const candidates = segmentCandidates(routeSegment(from, to, i - 1).routes);
    const buckets = new Map();
    for (const option of options) {
      for (const route of candidates) {
        const next = appendSegment(option, route, from.id, to.id);
        const key = `${next.segments[0].mode}|${route.mode}|${next.exitMode}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(next);
      }
    }
    // Keep a bounded set of prefixes for long waypoint lists. The entry/exit
    // modes determine the next transfer and the outer modes preserve diversity.
    options = [...buckets.values()].flatMap((bucket) => prioritizeExtremes(bucket.sort(compareOptions)).slice(0, maxRoutes));
    if (!options.length) break;
  }

  const byMode = {};
  for (const option of options.sort(compareOptions)) {
    const route = assembleRoute(option, points);
    (byMode[route.mode] ??= []).push(route);
  }
  return { byMode, routes: selectRoutes(byMode, maxRoutes) };
}

function itineraryMetrics(option, points) {
  const { segments, transfers } = option;
  const sum = (key) => segments.reduce((total, segment) => total + segment.metrics[key], 0);
  const breakdown = viaBreakdown(option, points);
  return {
    distanceKm: +sum('distanceKm').toFixed(1),
    transitDays: +option.days.toFixed(1),
    costIndex: +option.cost.toFixed(2),
    transferCount: sum('transferCount') + transfers.length,
    breakdown,
  };
}

// Catalog stops are explicit segment boundaries, just like via and gateway paths.
// Consecutive flights on one trunk share the initial cargo handling charge.
export function scoreItinerary(legs, countryOf, params) {
  return withCostParams(resolveCostParams(params), () => {
    if (!legs.length) return scoreRoute(null, []);
    const points = [];
    let option = null;
    for (let i = 0; i < legs.length;) {
      const { from, fromName, mode } = legs[i];
      const start = i++;
      const segment = legs[start].segmentIndex;
      if (segment !== undefined) {
        while (legs[i]?.segmentIndex === segment) i++;
      } else {
        while (mode === 'air' && legs[i]?.mode === 'air') i++;
      }
      const group = legs.slice(start, i);
      const legOptions = group.map(leg => legPricing(leg, countryOf));
      const metrics = scoreRoute(mode, group, { legOptions });
      points.push({ id: from, name_zh: fromName });
      option = appendSegment(option, { mode, metrics, legs: group }, from, group.at(-1).to);
    }
    return itineraryMetrics(option, points);
  });
}

export function assembleRoute(option, points) {
  const { routes, transfers } = option;
  const segments = option.segments.map((segment, segmentIndex) => ({
    ...segment, legs: segment.legs.map(leg => ({ ...leg, segmentIndex })),
  }));
  const detouredAround = [...new Set(routes.flatMap(route => route.detouredAround ?? []))];
  const mode = segments.map((segment) => routeMode(segment.mode)).join('-');
  const joinPaths = (arrays, key) => arrays.reduce((path, part) => {
    const sharesBoundary = path.length && key(path.at(-1)) === key(part[0]);
    path.push(...(sharesBoundary ? part.slice(1) : part));
    return path;
  }, []);
  return {
    mode,
    ...(detouredAround.length && { detourEstimated: true, detouredAround,
      detourReason: routes.find(route => route.detourEstimated)?.detourReason }),
    modeLabel: segments.map((segment) => segment.modeLabel).join('+'),
    likelihood: routes.every((route) => route.likelihood === 'primary') ? 'primary' : 'alternative',
    originGateway: routes[0].originGateway,
    destGateway: routes.at(-1).destGateway,
    chokepoints: [...new Map(routes.flatMap((route) => route.chokepoints).map((cp) => [cp.id, cp])).values()],
    nodeSequence: joinPaths(routes.map((route) => route.nodeSequence), (id) => id),
    waypoints: joinPaths(routes.map((route, index) => route.waypoints.map((waypoint, waypointIndex, waypoints) =>
      (index > 0 && waypointIndex === 0) || (index < routes.length - 1 && waypointIndex === waypoints.length - 1)
        ? { ...waypoint, role: 'via' }
        : waypoint
    )), (waypoint) => waypoint?.id),
    legs: segments.flatMap((segment) => segment.legs),
    segments,
    transfers,
    metrics: itineraryMetrics(option, points),
    signature: routes.map((route) => route.signature).join('|'),
  };
}
