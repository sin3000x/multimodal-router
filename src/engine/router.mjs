import { createGatewaySearch } from './gateway-search.mjs';
import { resolveCostParams } from './params.mjs';
import { withCostParams } from './cost-model.mjs';
import { haversineKm, normalizeLon } from './geo.mjs';
import { createSeaRouter } from './sea-router.mjs';
import { createAirRouter } from './air-router.mjs';
import { createLandRouter } from './land-router.mjs';
import { createSeaAirRouter } from './sea-air-router.mjs';
import { createCountryAvoidance } from './land-mask.mjs';
import { COORDINATE_PATTERN, combineViaRoutes, viaTokens } from './via-router.mjs';

// Internal segment and comparison calls inherit the outer request's synchronous scope.
function scoped(compute) {
  return (input) => withCostParams(resolveCostParams(input.params), () => compute(input));
}

// Truncation must not discard the cheapest option just because it is slow.
function extremesFirst(routes) {
  if (routes.length < 2) return routes;
  const fastest = routes.reduce((a, b) => a.metrics.transitDays <= b.metrics.transitDays ? a : b);
  const cheapest = routes.reduce((a, b) => a.metrics.costIndex <= b.metrics.costIndex ? a : b);
  return [...new Set([routes[0], fastest, cheapest, ...routes])];
}

const fold = (s) => String(s ?? '').normalize('NFKC').trim().toLowerCase();
const passageTypes = new Set(['chokepoint', 'airspace', 'sea_area']);
export const VALID_MODES = new Set(['sea', 'air', 'sea-air', 'rail', 'road']);

export function createRouter(compiledGraph, { gateways, onCandidate } = {}) {
  const nodes = compiledGraph.nodes ?? [];
  const portGroups = compiledGraph.portGroups ?? {};
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeByRefId = new Map();
  const nodeByCode = new Map();
  const nodesByAlias = new Map();
  const searchTermsById = new Map();
  const portGroupNamesById = new Map();
  const countryTermsByCode = new Map();
  const landConnectionsByNode = new Map();

  for (const [cityId, { aliases, ports }] of Object.entries(portGroups)) {
    const city = nodeById.get(cityId);
    if (!city) continue;
    const names = [city.name_zh, city.name_en, ...aliases].map(fold).filter(Boolean);
    for (const portId of ports) {
      const port = nodeById.get(portId);
      if (!port || (port.type !== 'port' && !port.functions?.includes('port'))) continue;
      portGroupNamesById.set(portId, [...(portGroupNamesById.get(portId) ?? []), ...names]);
    }
  }

  for (const edge of compiledGraph.landEdges ?? []) {
    if (!landConnectionsByNode.has(edge.from)) landConnectionsByNode.set(edge.from, []);
    landConnectionsByNode.get(edge.from).push(edge);
    if (edge.bidirectional) {
      if (!landConnectionsByNode.has(edge.to)) landConnectionsByNode.set(edge.to, []);
      landConnectionsByNode.get(edge.to).push({
        ...edge,
        from: edge.to,
        to: edge.from,
        ...(edge.coords ? { coords: [...edge.coords].reverse() } : {}),
      });
    }
  }

  for (const node of nodes) {
    if (node.type === 'country') {
      const code = fold(node.id);
      const names = [node.name_zh, node.name_en].map(fold).filter(Boolean);
      const aliases = (node.aliases ?? [])
        .filter((a) => !String(a).startsWith('country:'))
        .map(fold)
        .filter(Boolean);
      countryTermsByCode.set(node.id, { code, names, aliases });
    }
    for (const rid of node.refIds ?? (node.refId ? [node.refId] : [])) {
      nodeByRefId.set(rid, node);
    }
    if (node.code) {
      const cKey = node.code.trim().toUpperCase();
      // Prefer curated nodes over raw dataset entries when codes overlap
      if (!nodeByCode.has(cKey) || node.curated) {
        nodeByCode.set(cKey, node);
      }
    }
    const names = [
      node.name_zh,
      node.name_en,
    ].map(fold).filter(Boolean);
    const codes = [node.id, node.code].map(fold).filter(Boolean);
    const groupAliases = Object.hasOwn(portGroups, node.id) ? portGroups[node.id].aliases : [];
    const aliases = [...(node.aliases ?? []), ...groupAliases].map(fold).filter(Boolean);
    searchTermsById.set(node.id, { names, codes, aliases });
    for (const k of new Set([
      ...names, ...codes, ...aliases,
    ])) {
      if (!nodesByAlias.has(k)) nodesByAlias.set(k, []);
      nodesByAlias.get(k).push(node);
    }
  }

  const routeSea = createSeaRouter(compiledGraph, landConnectionsByNode, portGroups);
  const routeAir = createAirRouter(compiledGraph);
  const routeLand = createLandRouter(compiledGraph);
  const routeSeaAir = createSeaAirRouter(compiledGraph, { routeSea, routeAir });

  // The subrouter has no gateway policy, so segment queries cannot recursively expand.
  const passages = { ...compiledGraph.chokepoints?.coupledPassages };
  if (gateways?.independentPassages) {
    for (const [key, other] of [['CP_BAB', 'CP_SUEZ'], ['CP_SUEZ', 'CP_BAB']]) {
      passages[key] = (passages[key] ?? []).filter(id => id !== other);
    }
  }
  const segmentRouter = gateways?.enabled && createRouter({
    ...compiledGraph,
    chokepoints: { ...compiledGraph.chokepoints, coupledPassages: passages },
  });
  const gatewaySearch = segmentRouter && createGatewaySearch(compiledGraph, gateways, segmentRouter.findRoutes);

  function resolveNode(query) {
    if (!query) return null;
    if (typeof query === 'object' && Number.isFinite(query.lon) && Number.isFinite(query.lat)) {
      if (query.id && nodeById.has(query.id)) return nodeById.get(query.id);
      const label = query.name_zh || query.name_en || query.name || `${query.lon.toFixed(2)}, ${query.lat.toFixed(2)}`;
      return {
        ...query,
        id: query.id || `COORD_${normalizeLon(query.lon)}_${query.lat}`,
        type: query.type || 'custom',
        codeStandard: query.codeStandard || 'custom',
        name_zh: query.name_zh || label,
        name_en: query.name_en || label,
        lon: normalizeLon(query.lon),
        lat: query.lat,
      };
    }

    const str = String(query).trim();
    const direct = nodeById.get(str);
    if (direct?.curated) return direct;
    if (str.startsWith('port:')) {
      const port = nodeById.get(str.slice(5).toUpperCase());
      if (port?.functions?.includes('port')) return port;
    }
    if (nodeByRefId.has(str)) return nodeByRefId.get(str);
    if (direct) return direct;

    const coordMatch = str.match(COORDINATE_PATTERN);
    if (coordMatch) {
      const lon = normalizeLon(Number(coordMatch[1]));
      const lat = Number(coordMatch[2]);
      if (Math.abs(lat) <= 90) {
        return {
          id: `COORD_${lon}_${lat}`,
          type: 'custom',
          name_zh: `坐标 (${lon.toFixed(2)}, ${lat.toFixed(2)})`,
          name_en: `Coord (${lon.toFixed(2)}, ${lat.toFixed(2)})`,
          lon,
          lat,
        };
      }
    }

    const upper = str.toUpperCase();
    if (nodeByCode.has(upper)) return nodeByCode.get(upper);

    const exact = nodesByAlias.get(fold(str));
    if (exact?.length) {
      return [...exact].sort((a, b) => {
        const score = (n) => (n.curated ? 100 : 0) + (n.type === 'city' ? 30 : n.type === 'port' ? 20 : 10) + (n.isMajor ? 5 : 0);
        return score(b) - score(a);
      })[0];
    }

    return null;
  }

  function searchNodes(options = {}) {
    const { q = '', type = '', limit = 20, endpoint = false } =
      typeof options === 'string' ? { q: options } : options;
    const query = fold(q);
    const matches = [];
    for (const n of nodes) {
      if (n.type === 'country') continue;
      if (endpoint && passageTypes.has(n.type)) continue;
      if (type && n.type !== type) continue;
      if (!query) {
        if (n.curated || n.isMajor) matches.push({ node: n, score: n.curated ? 100 : 50 });
        continue;
      }
      const { names, codes, aliases } = searchTermsById.get(n.id);
      let score = 0;
      if (codes.includes(query) || names.includes(query)) score = 200;
      else if (aliases.includes(query)) score = 180;
      else if ([...codes, ...names, ...aliases].some((term) => term.startsWith(query))) score = 120;
      else if ([...names, ...aliases].some((term) => term.includes(query))) score = 60;
      if (endpoint && score < 150) {
        const groupNames = portGroupNamesById.get(n.id) ?? [];
        if (groupNames.some((group) => {
          if (!query.startsWith(group)) return false;
          const portQuery = query.slice(group.length).trim();
          return !portQuery || [...names, ...aliases].some((term) => term.startsWith(portQuery));
        })) score = 150;
      }
      if (score === 0 && n.country) {
        const ct = countryTermsByCode.get(n.country);
        if (ct) {
          const ctTerms = [...ct.names, ...ct.aliases];
          if (ct.names.includes(query) || ct.aliases.includes(query) || (query.length === 2 && ct.code === query)) {
            score = 50;
          } else if (query.length >= 2 && ctTerms.some((t) => t.startsWith(query))) {
            score = 40;
          } else {
            const matchedPrefix = ctTerms.find((term) => {
              if (!query.startsWith(term)) return false;
              const rest = query.slice(term.length).trim();
              return rest.length > 0 && [...codes, ...names, ...aliases].some((t) => t.includes(rest));
            });
            if (matchedPrefix) score = 155;
          }
        }
      }
      if (score > 0) {
        if (n.curated) score += 40;
        if (n.type === 'city') score += 20;
        if (n.isMajor) score += 10;
        if (n.isHub) score += 8;
        if (n.portTier === 1) score += 8;
        else if (n.portTier === 2) score += 4;
        if (n.routeCount) score += Math.min(12, Math.floor(n.routeCount / 15));
        matches.push({ node: n, score });
      }
    }
    matches.sort((a, b) => b.score - a.score || (a.node.name_en || '').localeCompare(b.node.name_en || ''));
    return matches.slice(0, limit).map(({ node }) => ({
      id: node.id,
      ...(node.refId ? { refId: node.refId } : {}),
      type: node.type,
      functions: node.functions ?? [node.type],
      code: node.code ?? null,
      codeStandard: node.codeStandard ?? 'custom',
      name_zh: node.name_zh,
      name_en: node.name_en,
      country: node.country,
      lon: node.lon,
      lat: node.lat,
      curated: Boolean(node.curated),
    }));
  }

  function interleaveDiverseRoutes(byMode, maxRoutes) {
    // Round-robin pick across available modes so business gets sea + sea detour + air + rail options
    const groups = Object.groupBy(Object.values(byMode).flat(), route => route.gatewayChain ?? route.mode);
    const buckets = Object.values(groups).map(extremesFirst);
    const out = [];
    let idx = 0;
    while (out.length < maxRoutes) {
      let added = false;
      for (const bucket of buckets) {
        if (idx < bucket.length) {
          out.push(bucket[idx]);
          added = true;
          if (out.length >= maxRoutes) break;
        }
      }
      if (!added) break;
      idx++;
    }
    return out;
  }

  function waypointRole(node, index, lastIndex) {
    if (index === 0) return 'origin';
    if (index === lastIndex) return 'destination';
    if (node.type === 'chokepoint' || node.type === 'airspace' || node.type === 'sea_area') {
      return 'chokepoint';
    }
    if (node.type === 'rail_border' || node.type === 'border') return 'border';
    if (node.type === 'port' || node.type === 'airport' || node.type === 'hub_airport') return 'gateway';
    return 'hub';
  }

  function buildWaypoints(nodeSequence, originNode, destNode) {
    const resolved = [];
    const seen = new Set();
    for (const id of nodeSequence ?? []) {
      if (seen.has(id)) continue;
      const node =
        id === originNode.id ? originNode : id === destNode.id ? destNode : nodeById.get(id);
      if (!node || !Number.isFinite(node.lon) || !Number.isFinite(node.lat)) continue;
      seen.add(id);
      resolved.push(node);
    }
    const lastIdx = resolved.length - 1;
    return resolved.map((node, idx) => ({
      id: node.id,
      type: node.type,
      name_zh: node.name_zh || node.name_en || node.id,
      name_en: node.name_en || node.name_zh || node.id,
      lon: node.lon,
      lat: node.lat,
      role: waypointRole(node, idx, lastIdx),
    }));
  }

  function resolveAvoid(avoid) {
    const tokens = Array.isArray(avoid)
      ? avoid
      : String(avoid ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const seen = new Set();
    for (const token of tokens) {
      const trimmed = String(token ?? '').trim();
      if (!trimmed) continue;
      const canonical = resolveNode(trimmed)?.id;
      if (!canonical) throw Object.assign(new Error(`Unknown avoid node: ${trimmed}`), { statusCode: 400 });
      if (!seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  }

  function resolveVia(via) {
    return viaTokens(via).map((value) => {
      const node = resolveNode(value);
      if (!node) {
        throw Object.assign(new Error(`Unknown via node: ${value}`), { statusCode: 400 });
      }
      return node;
    });
  }

  function hitsCountry(route, avoid, mask) {
    return route.nodeSequence.some(id => avoid.has(nodeById.get(id)?.country)) ||
      Boolean(mask && route.legs.some(leg => (leg.mode === 'road' || leg.mode === 'rail') &&
        leg.geometry && mask(leg.geometry)));
  }

  function findRoutes({
    params,
    from,
    to,
    modes = ['sea', 'air', 'rail', 'road'],
    avoid = [],
    via,
    segmentModes,
    maxRoutes = 8,
    includeGeometry = false,
  }, blocksCountryPath, isViaSegment = false) {
    const originNode = resolveNode(from);
    if (!originNode) throw new Error(`Unknown origin node: ${from}`);
    const destNode = resolveNode(to);
    if (!destNode) throw new Error(`Unknown destination node: ${to}`);

    const modeList = Array.isArray(modes) ? modes : String(modes).split(',').map((s) => s.trim()).filter(Boolean);
    const unknownModes = modeList.filter((m) => !VALID_MODES.has(m));
    if (unknownModes.length > 0) {
      throw Object.assign(
        new Error(`Unknown mode(s): ${unknownModes.join(', ')} (allowed: ${[...VALID_MODES].join(', ')})`),
        { statusCode: 400 }
      );
    }
    const requestedModes = new Set(modeList);
    const resolvedAvoid = resolveAvoid(avoid);
    const avoidSet = new Set(resolvedAvoid);
    avoidSet.delete(originNode.id);
    avoidSet.delete(destNode.id);
    const airAvoidSet = new Set(avoidSet);
    for (const { id, type } of [originNode, destNode]) {
      if (resolvedAvoid.includes(id) && ['airport', 'hub_airport', 'country'].includes(type)) {
        airAvoidSet.add(id);
      }
    }

    const viaNodes = resolveVia(via);
    if (segmentModes !== undefined && (!viaNodes.length || !Array.isArray(segmentModes) ||
        segmentModes.length !== viaNodes.length + 1 || !segmentModes.every(mode => requestedModes.has(mode)))) {
      throw Object.assign(new Error('segmentModes requires via and one enabled mode per segment'), { statusCode: 400 });
    }
    const viaIds = viaNodes.map((node) => node.id);
    const byMode = {
      sea: [],
      air: [],
      'sea-air': [],
      rail: [],
      road: [],
      local: [],
    };

    const mask = blocksCountryPath ?? (isViaSegment ? undefined : createCountryAvoidance(avoidSet));
    const checkCountries = Boolean(mask) || resolvedAvoid.some(id => nodeById.get(id)?.type === 'country');
    const opts = { avoidSet, includeGeometry: includeGeometry || Boolean(mask), blocksCountryPath: mask };
    let selected;
    let gatewayStats;
    const scopedSearch = !viaNodes.length && !isViaSegment && gatewaySearch && gatewaySearch.applies(originNode, destNode);

    if (viaNodes.length) {
      const routeSegment = (from, to, index) => findRoutes({
        from, to, modes: segmentModes ? [segmentModes[index]] : modeList, avoid: [...airAvoidSet], includeGeometry, maxRoutes: 24,
      }, mask, true);
      const combined = viaIds.some((id) => avoidSet.has(id))
        ? { routes: [], byMode: {} }
        : combineViaRoutes([originNode, ...viaNodes, destNode], routeSegment, maxRoutes, interleaveDiverseRoutes);
      Object.assign(byMode, combined.byMode);
      const itinerary = [originNode.id, ...viaIds, destNode.id].join('>');
      selected = combined.routes.map((route, i) => ({
        routeId: `${itinerary}|${route.mode}|${i + 1}`,
        ...route,
      }));
    } else if (originNode.id === destNode.id) {
      byMode.local = routeLand(originNode, destNode, opts);
    } else {
      if (scopedSearch) {
        const { byChain, stats } = gatewaySearch.search(originNode, destNode, requestedModes, airAvoidSet, includeGeometry, params, onCandidate);
        gatewayStats = stats;
        for (const routes of Object.values(byChain)) {
          for (const route of routes) byMode[route.mode].push(route);
        }
      } else if (requestedModes.has('sea')) byMode.sea = routeSea(originNode, destNode, opts);
      if (!scopedSearch && requestedModes.has('air')) byMode.air = routeAir(originNode, destNode, { ...opts, avoidSet: airAvoidSet });
      if (requestedModes.has('sea-air')) {
        byMode['sea-air'] = scopedSearch
          ? segmentRouter.findRoutes({from:originNode,to:destNode,modes:['sea-air'],avoid,params,includeGeometry,maxRoutes:24}).routes
            .filter(r=>gatewaySearch.portIds.includes(r.originGateway.id) && gatewaySearch.airportIds.includes(r.destGateway.id)
              && gatewaySearch.airportIds.includes(r.viaHub.id) && r.legs.filter(l=>l.mode==='sea').every(l=>gatewaySearch.portIds.includes(l.to)))
            .map(({routeId, ...route})=>route)
          : routeSeaAir(originNode, destNode, opts);
      }
      if (requestedModes.has('rail') || requestedModes.has('road')) {
        const landRoutes = routeLand(originNode, destNode, opts);
        for (const r of landRoutes) {
          if (requestedModes.has(r.mode)) byMode[r.mode].push(r);
        }
      }
    }

    if (!viaNodes.length && checkCountries) {
      for (const mode of Object.keys(byMode)) {
        byMode[mode] = byMode[mode].filter(route => !hitsCountry(route, avoidSet, mask));
      }
    }
    selected ??= interleaveDiverseRoutes(byMode, maxRoutes).map((route, i) => ({
      routeId: `${originNode.id}>${destNode.id}|${route.mode}|${i + 1}`,
      ...route,
      waypoints: buildWaypoints(route.nodeSequence, originNode, destNode),
    }));

    if (!includeGeometry && mask && !viaNodes.length) stripGeometry(selected);
    const straightLineKm = +haversineKm(originNode.lon, originNode.lat, destNode.lon, destNode.lat).toFixed(1);

    return {
      graphVersion: compiledGraph.graphVersion,
      origin: {
        id: originNode.id,
        ...(originNode.refId ? { refId: originNode.refId } : {}),
        type: originNode.type,
        code: originNode.code ?? null,
        codeStandard: originNode.codeStandard ?? 'custom',
        name_zh: originNode.name_zh,
        name_en: originNode.name_en,
        lon: originNode.lon,
        lat: originNode.lat,
      },
      destination: {
        id: destNode.id,
        ...(destNode.refId ? { refId: destNode.refId } : {}),
        type: destNode.type,
        code: destNode.code ?? null,
        codeStandard: destNode.codeStandard ?? 'custom',
        name_zh: destNode.name_zh,
        name_en: destNode.name_en,
        lon: destNode.lon,
        lat: destNode.lat,
      },
      straightLineKm,
      avoid: [...(requestedModes.has('air') ? airAvoidSet : avoidSet)],
      ...(viaIds.length ? { via: viaIds } : {}),
      routes: selected,
      ...(gatewayStats && { gatewayStats }),
      countsByMode: Object.fromEntries(Object.entries(byMode).map(([mode, routes]) => [mode, routes.length])),
    };
  }

  function stripGeometry(routes) {
    for (const route of routes) route.legs = route.legs.map(({ geometry, ...leg }) => leg);
  }

  function compareDisruption({
    params,
    from,
    to,
    modes = ['sea', 'air', 'rail', 'road'],
    avoid = [],
    via,
    segmentModes,
    maxRoutes = 8,
    includeGeometry = false,
  }) {
    const resolved = resolveAvoid(avoid);
    const countryMask = createCountryAvoidance(new Set(resolved));
    const baseline = findRoutes({ params, from, to, modes, avoid: [], maxRoutes: 12,
      includeGeometry: includeGeometry || Boolean(countryMask) });
    const disrupted = resolved.length
      ? findRoutes({ params, from, to, modes, avoid: resolved, maxRoutes: 12, includeGeometry }, countryMask)
      : baseline;
    const explicitVia = viaTokens(via).length || segmentModes !== undefined
      ? findRoutes({ params, from, to, modes, avoid, via, segmentModes, maxRoutes, includeGeometry })
      : null;

    const avoidSet = new Set(disrupted.avoid);
    const expandedAvoid = new Set(avoidSet);
    const coupled = disrupted.gatewayStats ? passages : compiledGraph.chokepoints?.coupledPassages;
    for (const id of avoidSet) {
      for (const c of coupled?.[id] ?? []) expandedAvoid.add(c);
    }

    const bestBaseByMode = new Map();
    for (const r of baseline.routes) {
      const curr = bestBaseByMode.get(r.gatewayChain ?? r.mode);
      if (!curr || r.metrics.transitDays < curr.metrics.transitDays) {
        bestBaseByMode.set(r.gatewayChain ?? r.mode, r);
      }
    }

    const affected = baseline.routes.filter((r) =>
      r.nodeSequence.some(id => expandedAvoid.has(id)) ||
      r.chokepoints.some(cp => expandedAvoid.has(cp.id)) ||
      hitsCountry(r, expandedAvoid, countryMask)
    );
    if (countryMask && !includeGeometry) stripGeometry(baseline.routes);

    const alternatives = [];
    const landSubstitutions = [];
    for (const r of disrupted.routes) {
      const base = bestBaseByMode.get(r.gatewayChain ?? r.mode);
      const deltaDays = base ? +(r.metrics.transitDays - base.metrics.transitDays).toFixed(1) : null;
      const costMultiplier = base && base.metrics.costIndex > 0
        ? +(r.metrics.costIndex / base.metrics.costIndex).toFixed(2)
        : null;
      const enriched = { ...r, deltaDays, costMultiplier };
      if ((r.mode === 'rail' && r.gatewayChain !== 'rail-sea') || r.mode === 'road') {
        landSubstitutions.push(enriched);
      } else if (alternatives.length < maxRoutes) {
        alternatives.push(enriched);
      }
    }

    const fastestDays = routes => routes.length ? Math.min(...routes.map(r => r.metrics.transitDays)) : null;
    const baselineSea = baseline.routes.filter((r) => r.mode === 'sea');
    const survivingSea = disrupted.routes.filter((r) => r.mode === 'sea');
    const seaCutOff = baselineSea.length > 0 && survivingSea.length === 0;
    const seaDetoured = baselineSea.length > 0 && affected.some((r) => r.mode === 'sea') && survivingSea.length > 0;

    return {
      graphVersion: compiledGraph.graphVersion,
      origin: baseline.origin,
      destination: baseline.destination,
      avoid: [...avoidSet],
      ...(disrupted.gatewayStats && { gatewayStats: { baseline: baseline.gatewayStats, disrupted: disrupted.gatewayStats } }),
      baseline: baseline.routes.slice(0, maxRoutes),
      affected,
      alternatives,
      landSubstitutions,
      ...(explicitVia && { via: explicitVia.via, viaRoutes: explicitVia.routes }),
      impactSummary: {
        affectedBaselineRoutes: affected.length,
        totalBaselineRoutes: baseline.routes.length,
        seaCutOff,
        seaDetoured,
        survivingSeaCount: survivingSea.length,
        bestAlternativeDays: fastestDays([...alternatives, ...landSubstitutions]),
        bestLandDays: fastestDays(landSubstitutions),
      },
    };
  }

  return {
    gatewayInfo: gatewaySearch ? {source:gatewaySearch.source, airports:gatewaySearch.airportIds.length, ports:gatewaySearch.portIds.length, independentPassages:gateways.independentPassages} : false,
    resolveNode,
    resolveAvoid,
    resolveVia,
    searchNodes,
    findRoutes: scoped(findRoutes),
    compareDisruption: scoped(compareDisruption),
    chokepoints: [
      ...(compiledGraph.chokepoints?.passages ?? []),
      ...(compiledGraph.chokepoints?.airspaces ?? []),
    ],
  };
}
