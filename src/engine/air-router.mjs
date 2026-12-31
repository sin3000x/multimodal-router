import { SEARCH_PARAMS } from './params.mjs';
import {
  compilePolygonRings,
  greatCirclePoints,
  haversineKm,
  pointInBox,
  pointInCompiledRings,
} from './geo.mjs';
import { borderPenalty, pricedLegs, scoreRoute } from './cost-model.mjs';
import { crossesOpenSea } from './land-mask.mjs';

const USER_AIRSPACE_DETOUR = '空域绕飞（估算）';
const DEFAULT_AIRSPACE_DETOUR = '绕飞乌克兰冲突空域';

export function createAirRouter(graph) {
  const airports = graph.nodes.filter(
    (n) => (n.type === 'airport' || n.type === 'hub_airport') && Number.isFinite(n.lon) && Number.isFinite(n.lat)
  );
  const airportById = new Map(airports.map((a) => [a.id, a]));
  const cargoHubs = airports.filter((a) => a.isHub);
  const defaultClosed = graph.chokepoints?.defaultClosedAirspaces ?? [];
  const defaultClosedIds = new Set(defaultClosed.map(({ id }) => id));
  const airspaces = [...(graph.chokepoints?.airspaces ?? []), ...defaultClosed].map((as) => ({
    ...as,
    compiledPolygons: compilePolygonRings(as.polygons ?? []),
  }));
  const airspaceById = new Map(airspaces.map((a) => [a.id, a]));
  const sampledPairs = new Map();
  const airportAirspaces = new Map();

  const airAdj = new Map();
  for (const [u, v, carriers = 1, freighter = 0] of graph.airnet?.edges ?? []) {
    if (!airAdj.has(u)) airAdj.set(u, new Map());
    if (!airAdj.has(v)) airAdj.set(v, new Map());
    const meta = { carriers, isFreighter: Boolean(freighter) };
    airAdj.get(u).set(v, meta);
    airAdj.get(v).set(u, meta);
  }
  const gatewayAirports = airports.filter((airport) => airAdj.has(airport.id));

  function getAirEdge(aId, bId) {
    return airAdj.get(aId)?.get(bId) ?? null;
  }

  function airportAvoided(ap, avoidSet) {
    return avoidSet.has(ap.id) || avoidSet.has(ap.country);
  }

  function selectGatewayAirports(node, { maxKm = SEARCH_PARAMS.airSearch.destGatewayRadiusKm, limit = 2, avoidSet, referenceNode = null } = {}) {
    if (node.type === 'airport' || node.type === 'hub_airport') {
      if (!airAdj.has(node.id) || airportAvoided(node, avoidSet)) return [];
      return [{ airport: node, drayageKm: 0 }];
    }
    if (node.type === 'country' && node.country) {
      const baseScore = (ap) =>
        (ap.isHub ? 1000 : 0) + (ap.curated ? 300 : 0) + (ap.isMajor ? 100 : 0) + (ap.routeCount ?? 0);
      const inCountry = gatewayAirports
        .filter((ap) => ap.country === node.country && !airportAvoided(ap, avoidSet))
        .sort((a, b) => baseScore(b) - baseScore(a));
      if (inCountry.length) {
        const qualified = inCountry.filter((ap) => ap.isHub || ap.curated || ap.isMajor);
        let pool = (qualified.length >= 3 ? qualified : inCountry).slice(0, 12);
        if (referenceNode && Number.isFinite(referenceNode.lon) && Number.isFinite(referenceNode.lat)) {
          pool = [...pool].sort((a, b) => {
            const rank = (ap) =>
              haversineKm(ap.lon, ap.lat, referenceNode.lon, referenceNode.lat) -
              (ap.isHub ? 1200 : 0) -
              (ap.curated ? 400 : 0) -
              Math.min(600, (ap.routeCount ?? 0) * 3);
            return rank(a) - rank(b);
          });
        }
        const targetCount = Math.max(limit, 3);
        const chosen = [];
        for (const ap of pool) {
          if (chosen.length >= targetCount) break;
          if (chosen.some((c) => haversineKm(c.lon, c.lat, ap.lon, ap.lat) < 100)) continue;
          chosen.push(ap);
        }
        return chosen.map((airport) => ({ airport, drayageKm: 0 }));
      }
    }
    const candidates = [];
    for (const ap of gatewayAirports) {
      if (airportAvoided(ap, avoidSet)) continue;
      const d = haversineKm(node.lon, node.lat, ap.lon, ap.lat);
      if (d <= maxKm) {
        const routeBonus = Math.min(30, (ap.routeCount ?? 0) * 0.15);
        const rank = d - (ap.curated ? 45 : 0) - (ap.isHub ? 45 : 0) - routeBonus - (ap.isMajor ? 15 : 0);
        candidates.push({ airport: ap, drayageKm: +d.toFixed(1), rank });
      }
    }
    candidates.sort((a, b) => a.rank - b.rank);
    const overland = candidates.filter(
      ({ airport }) => !crossesOpenSea([node.lon, node.lat], [airport.lon, airport.lat])
    );
    const chosen = overland.length ? overland : candidates;
    return chosen.slice(0, limit).map(({ airport, drayageKm }) => ({ airport, drayageKm }));
  }

  function pointInAirspace(pt, as) {
    if (as.compiledPolygons?.length) return pointInCompiledRings(pt, as.compiledPolygons);
    return (as.boxes ?? []).some((box) => pointInBox(pt, box));
  }

  function airspacesAtAirport(ap) {
    if (!airportAirspaces.has(ap.id)) {
      airportAirspaces.set(ap.id, airspaces
        .filter((as) => pointInAirspace([ap.lon, ap.lat], as))
        .map(({ id }) => id));
    }
    return airportAirspaces.get(ap.id);
  }

  function sampleAirportPair(from, to) {
    const reverse = from.id > to.id;
    const [a, b] = reverse ? [to, from] : [from, to];
    const key = `${a.id}:${b.id}`;
    if (!sampledPairs.has(key)) {
      const directKm = haversineKm(a.lon, a.lat, b.lon, b.lat);
      const start = [a.lon, a.lat];
      const end = [b.lon, b.lat];
      const steps = Math.max(7, Math.ceil(directKm / 100));
      const points = greatCirclePoints(start, end, steps);
      const hits = [];
      for (const as of airspaces) {
        const contains = (point) => pointInAirspace(point, as);
        const first = points.findIndex(contains);
        if (first !== -1) hits.push({ id: as.id, first, last: points.findLastIndex(contains) });
      }
      sampledPairs.set(key, {
        directKm,
        // Keep detection at 100 km spacing even when the display reaches its 120-point cap.
        coords: steps > 119 ? greatCirclePoints(start, end, 119) : points,
        forward: hits.toSorted((a, b) => a.first - b.first).map(({ id }) => id),
        backward: hits.toSorted((a, b) => b.last - a.last).map(({ id }) => id),
      });
    }
    return { ...sampledPairs.get(key), reverse };
  }

  function planAirSegment(fromAp, toAp, avoidSet) {
    const endpointAirspaces = [...airspacesAtAirport(fromAp), ...airspacesAtAirport(toAp)];
    if (endpointAirspaces.some((id) => avoidSet.has(id))) return null;

    const { directKm, coords, forward, backward, reverse } = sampleAirportPair(fromAp, toAp);
    const crossed = reverse ? backward : forward;
    const blocked = crossed.filter((id) => avoidSet.has(id) ||
      (defaultClosedIds.has(id) && fromAp.country !== toAp.country && !endpointAirspaces.includes(id)));
    const factor = 1 + blocked.reduce((sum, id) => sum + (airspaceById.get(id).detourFactor - 1), 0);
    const detourReason = blocked.some((id) => avoidSet.has(id)) ? USER_AIRSPACE_DETOUR
      : blocked.length ? DEFAULT_AIRSPACE_DETOUR : null;

    return {
      distanceKm: +(directKm * factor).toFixed(1),
      airspaces: crossed.filter((id) => !blocked.includes(id) && !defaultClosedIds.has(id)),
      coords,
      reverse,
      detourReason,
      ...(blocked.length && { detourEstimated: true, detouredAround: blocked }),
    };
  }

  function buildAirCandidate(
    originNode,
    destNode,
    oa,
    da,
    flightSegments,
    { includeGeometry, isPrimary, techStop = false }
  ) {
    const legs = [];
    const legOptions = [];
    if (oa.airport.id !== originNode.id && oa.drayageKm > 1) {
      const bp = borderPenalty(originNode.country, oa.airport.country);
      legs.push({
        kind: 'drayage',
        mode: 'road',
        from: originNode.id,
        fromName: originNode.name_zh || originNode.name_en,
        to: oa.airport.id,
        toName: oa.airport.name_zh || oa.airport.name_en,
        corridor: '机场短驳',
        distanceKm: oa.drayageKm,
        ...(includeGeometry && {
          geometry: [
            [originNode.lon, originNode.lat],
            [oa.airport.lon, oa.airport.lat],
          ],
        }),
      });
      legOptions.push({ borderTypes: bp.types ?? [], borderDays: bp.days, borderCost: bp.cost });
    }

    const crossedIds = new Set();
    for (const seg of flightSegments) {
      for (const asId of seg.airspaces) crossedIds.add(asId);
      legs.push({
        kind: 'trunk',
        mode: 'air',
        from: seg.from.id,
        fromName: seg.from.name_zh || seg.from.name_en,
        to: seg.to.id,
        toName: seg.to.name_zh || seg.to.name_en,
        distanceKm: seg.distanceKm,
        passages: seg.airspaces,
        ...(seg.detourEstimated && {
          detourEstimated: true,
          detouredAround: seg.detouredAround,
          detourReason: seg.detourReason,
        }),
        ...(includeGeometry && {
          geometry: seg.reverse ? seg.coords.toReversed() : seg.coords,
        }),
      });
      legOptions.push({
        isTechStop: Boolean(seg.isTechStop),
        thinRoute: Boolean(seg.thinRoute),
      });
    }

    if (da.airport.id !== destNode.id && da.drayageKm > 1) {
      const bp = borderPenalty(da.airport.country, destNode.country);
      legs.push({
        kind: 'drayage',
        mode: 'road',
        from: da.airport.id,
        fromName: da.airport.name_zh || da.airport.name_en,
        to: destNode.id,
        toName: destNode.name_zh || destNode.name_en,
        corridor: '机场提货短驳',
        distanceKm: da.drayageKm,
        ...(includeGeometry && {
          geometry: [
            [da.airport.lon, da.airport.lat],
            [destNode.lon, destNode.lat],
          ],
        }),
      });
      legOptions.push({ borderTypes: bp.types ?? [], borderDays: bp.days, borderCost: bp.cost });
    }

    const chokepoints = [...crossedIds].map((id) => {
      const as = airspaceById.get(id);
      return {
        id,
        name_zh: as?.name_zh ?? id,
        name_en: as?.name_en ?? id,
        major: true,
      };
    });

    const nodeSequence = [originNode.id];
    if (oa.airport.id !== originNode.id) nodeSequence.push(oa.airport.id);
    for (const seg of flightSegments) {
      for (const asId of seg.airspaces) {
        if (!nodeSequence.includes(asId)) nodeSequence.push(asId);
      }
      if (!nodeSequence.includes(seg.to.id)) nodeSequence.push(seg.to.id);
    }
    if (da.airport.id !== destNode.id && nodeSequence[nodeSequence.length - 1] !== destNode.id) {
      nodeSequence.push(destNode.id);
    }

    const metrics = scoreRoute('air', legs, { chokepointCount: chokepoints.length, legOptions });
    const viaHubs = flightSegments.slice(0, -1).map((s) => s.to);
    const viaKey = viaHubs.length ? viaHubs.map((h) => h.id).join('+') : 'DIRECT';
    const signature = `air:${oa.airport.id}:${viaKey}:${da.airport.id}`;

    const detouredAround = [...new Set(flightSegments.flatMap((seg) => seg.detouredAround ?? []))];
    const detourReason = flightSegments.some((seg) => seg.detourReason === USER_AIRSPACE_DETOUR)
      ? USER_AIRSPACE_DETOUR
      : detouredAround.length ? DEFAULT_AIRSPACE_DETOUR
        : techStop ? '安克雷奇技术经停' : null;

    const candidate = {
      mode: 'air',
      modeLabel: '空运',
      likelihood: isPrimary ? 'primary' : 'alternative',
      ...(detourReason && { detourReason }),
      ...(detouredAround.length && { detourEstimated: true, detouredAround }),
      originGateway: { id: oa.airport.id, name: oa.airport.name_zh || oa.airport.name_en, code: oa.airport.code ?? null },
      destGateway: { id: da.airport.id, name: da.airport.name_zh || da.airport.name_en, code: da.airport.code ?? null },
      ...(viaHubs.length === 1 && {
        viaHub: {
          id: viaHubs[0].id,
          name: viaHubs[0].name_zh || viaHubs[0].name_en,
          code: viaHubs[0].code ?? null,
        },
      }),
      chokepoints,
      nodeSequence,
      legs: pricedLegs(legs, legOptions),
      metrics,
      signature,
    };
    Object.defineProperty(candidate, 'legOptions', { value: legOptions, enumerable: false });
    return candidate;
  }

  return function routeAir(originNode, destNode, { avoidSet = new Set(), includeGeometry = false } = {}) {
    const originAps = selectGatewayAirports(originNode, {
      maxKm: SEARCH_PARAMS.airSearch.originGatewayRadiusKm,
      limit: originNode.type === 'country' ? 4 : 2,
      avoidSet,
      referenceNode: destNode,
    });
    const destAps = selectGatewayAirports(destNode, {
      maxKm: SEARCH_PARAMS.airSearch.destGatewayRadiusKm,
      limit: destNode.type === 'country' ? 4 : 2,
      avoidSet,
      referenceNode: originNode,
    });
    if (!originAps.length || !destAps.length) return [];

    const results = new Map();
    const oa = originAps[0];
    const da = destAps[0];
    if (oa.airport.id === da.airport.id) return [];

    // 1. Real non-stop flights across gateway combinations
    for (const oaCand of originAps) {
      for (const daCand of destAps) {
        if (oaCand.airport.id === daCand.airport.id) continue;

        const directKm = haversineKm(oaCand.airport.lon, oaCand.airport.lat, daCand.airport.lon, daCand.airport.lat);
        if (directKm > SEARCH_PARAMS.airSearch.maxDirectKm) continue;

        const edge = getAirEdge(oaCand.airport.id, daCand.airport.id);
        if (!edge) continue;

        const seg = planAirSegment(oaCand.airport, daCand.airport, avoidSet);
        if (!seg) continue;

        const candidate = buildAirCandidate(
          originNode,
          destNode,
          oaCand,
          daCand,
          [{
            from: oaCand.airport,
            to: daCand.airport,
            ...seg,
            thinRoute: edge.carriers === 1 && !edge.isFreighter,
          }],
          { includeGeometry, isPrimary: results.size === 0 }
        );
        if (!results.has(candidate.signature)) results.set(candidate.signature, candidate);
      }
    }

    // 2. Trans-Pacific ANC tech-stop for ultra-long-haul freighter routes (> 8,500 km)
    const ancNode = airportById.get('ANC');
    const primaryDirectKm = haversineKm(oa.airport.lon, oa.airport.lat, da.airport.lon, da.airport.lat);
    if (ancNode && !airportAvoided(ancNode, avoidSet) && primaryDirectKm > SEARCH_PARAMS.airSearch.techStopMinKm) {
      for (const oaCand of originAps) {
        const e1 = getAirEdge(oaCand.airport.id, 'ANC');
        const e2 = getAirEdge('ANC', da.airport.id);
        if (!e1 || !e2) continue;
        const d1 = haversineKm(oaCand.airport.lon, oaCand.airport.lat, ancNode.lon, ancNode.lat);
        const d2 = haversineKm(ancNode.lon, ancNode.lat, da.airport.lon, da.airport.lat);
        if ((d1 + d2) / Math.max(1, primaryDirectKm) > SEARCH_PARAMS.airSearch.techStopMaxDetour) continue;

        const seg1 = planAirSegment(oaCand.airport, ancNode, avoidSet);
        const seg2 = planAirSegment(ancNode, da.airport, avoidSet);
        if (!seg1 || !seg2) continue;

        const candidate = buildAirCandidate(
          originNode,
          destNode,
          oaCand,
          da,
          [
            {
              from: oaCand.airport,
              to: ancNode,
              ...seg1,
            },
            {
              from: ancNode,
              to: da.airport,
              ...seg2,
              isTechStop: true,
            },
          ],
          { includeGeometry, isPrimary: results.size === 0, techStop: true }
        );
        if (!results.has(candidate.signature)) results.set(candidate.signature, candidate);
      }
    }

    // 3. Real 1-stop hub connections
    const hubOptions = [];
    for (const oaCand of originAps) {
      const neighbors = airAdj.get(oaCand.airport.id);
      const pool = [...neighbors.keys()].map((id) => airportById.get(id)).filter(Boolean);

      for (const hub of pool) {
        if (hub.id === oaCand.airport.id || hub.id === da.airport.id) continue;
        if (airportAvoided(hub, avoidSet)) continue;
        if (!hub.isHub && (hub.routeCount ?? 0) < SEARCH_PARAMS.airSearch.hubMinRouteCount) continue;
        const originIsMajorHub = Boolean(oaCand.airport.isHub && (oaCand.airport.routeCount ?? 0) >= SEARCH_PARAMS.airSearch.hubMinRouteCount);
        const destIsMajorHub = Boolean(da.airport.isHub && (da.airport.routeCount ?? 0) >= SEARCH_PARAMS.airSearch.hubMinRouteCount);
        if (oaCand.airport.country !== da.airport.country && hub.country) {
          // Allow origin-country domestic feeder hubs for regional/inland origins (non-major hubs),
          // while keeping major international origin hubs focused on third-country hubs for diversity.
          if (hub.country === oaCand.airport.country && originIsMajorHub) continue;
          // Symmetrically, allow destination-country hubs only when the destination is not already a major hub,
          // preventing pointless domestic tail hops (e.g. PVG -> MUC -> FRA) on major trunk corridors.
          if (hub.country === da.airport.country && destIsMajorHub) continue;
        }

        const e1 = neighbors.get(hub.id);
        const e2 = getAirEdge(hub.id, da.airport.id);
        if (!e1 || !e2) continue;

        const d1 = haversineKm(oaCand.airport.lon, oaCand.airport.lat, hub.lon, hub.lat);
        const d2 = haversineKm(hub.lon, hub.lat, da.airport.lon, da.airport.lat);
        if (d1 < SEARCH_PARAMS.airSearch.hubMinLegKm || d2 < SEARCH_PARAMS.airSearch.hubMinLegKm || d1 > SEARCH_PARAMS.airSearch.maxDirectKm || d2 > SEARCH_PARAMS.airSearch.maxDirectKm) continue;

        const maxDetour = primaryDirectKm > SEARCH_PARAMS.airSearch.ultraLongKm ? SEARCH_PARAMS.airSearch.hubMaxDetourUltraLong : SEARCH_PARAMS.airSearch.hubMaxDetour;
        if ((d1 + d2) / Math.max(200, primaryDirectKm) > maxDetour) continue;

        const carrierBonus = Math.min(800, (e1.carriers + e2.carriers) * 35);
        const hubBonus = (hub.isHub ? 600 : 0) + (e1.isFreighter || e2.isFreighter ? 250 : 0);
        hubOptions.push({
          oaCand,
          hub,
          e1,
          e2,
          totalKm: d1 + d2,
          score: d1 + d2 - hubBonus - carrierBonus,
        });
      }
    }

    hubOptions.sort((a, b) => a.score - b.score);
    const chosenHubs = [];
    for (const opt of hubOptions) {
      if (chosenHubs.length >= SEARCH_PARAMS.airSearch.maxOneStopHubs) break;
      const tooClose = chosenHubs.some(
        (c) => haversineKm(c.hub.lon, c.hub.lat, opt.hub.lon, opt.hub.lat) < SEARCH_PARAMS.airSearch.hubMinSpacingKm
      );
      if (tooClose) continue;

      const seg1 = planAirSegment(opt.oaCand.airport, opt.hub, avoidSet);
      const seg2 = seg1 ? planAirSegment(opt.hub, da.airport, avoidSet) : null;
      if (!seg1 || !seg2) continue;

      chosenHubs.push(opt);
      const candidate = buildAirCandidate(
        originNode,
        destNode,
        opt.oaCand,
        da,
        [
          {
            from: opt.oaCand.airport,
            to: opt.hub,
            ...seg1,
            thinRoute: opt.e1.carriers === 1 && !opt.e1.isFreighter,
          },
          {
            from: opt.hub,
            to: da.airport,
            ...seg2,
            thinRoute: opt.e2.carriers === 1 && !opt.e2.isFreighter,
          },
        ],
        { includeGeometry, isPrimary: results.size === 0 }
      );
      if (!results.has(candidate.signature)) results.set(candidate.signature, candidate);
    }

    // 4. 2-stop hub fallback for remote destinations when no 0-stop or 1-stop exists
    if (results.size === 0) {
      const twoStopOptions = [];
      const oaNeighbors = airAdj.get(oa.airport.id);
      if (oaNeighbors) {
        for (const h1 of cargoHubs) {
          if (h1.id === oa.airport.id || h1.id === da.airport.id || airportAvoided(h1, avoidSet)) continue;
          const e1 = oaNeighbors.get(h1.id);
          if (!e1) continue;
          const h1Neighbors = airAdj.get(h1.id);
          if (!h1Neighbors) continue;
          for (const [h2Id, e2] of h1Neighbors.entries()) {
            const h2 = airportById.get(h2Id);
            if (!h2 || h2.id === oa.airport.id || h2.id === da.airport.id || airportAvoided(h2, avoidSet)) continue;
            if (!h2.isHub && (h2.routeCount ?? 0) < SEARCH_PARAMS.airSearch.twoStopHubMinRouteCount) continue;
            const e3 = getAirEdge(h2.id, da.airport.id);
            if (!e3) continue;
            const d1 = haversineKm(oa.airport.lon, oa.airport.lat, h1.lon, h1.lat);
            const d2 = haversineKm(h1.lon, h1.lat, h2.lon, h2.lat);
            const d3 = haversineKm(h2.lon, h2.lat, da.airport.lon, da.airport.lat);
            if ((d1 + d2 + d3) / Math.max(200, primaryDirectKm) > SEARCH_PARAMS.airSearch.twoStopMaxDetour) continue;
            twoStopOptions.push({ h1, h2, e1, e2, e3, totalKm: d1 + d2 + d3 });
          }
        }
      }
      twoStopOptions.sort((a, b) => a.totalKm - b.totalKm);
      for (const opt of twoStopOptions.slice(0, 4)) {
        const s1 = planAirSegment(oa.airport, opt.h1, avoidSet);
        const s2 = s1 ? planAirSegment(opt.h1, opt.h2, avoidSet) : null;
        const s3 = s2 ? planAirSegment(opt.h2, da.airport, avoidSet) : null;
        if (!s1 || !s2 || !s3) continue;
        const candidate = buildAirCandidate(
          originNode,
          destNode,
          oa,
          da,
          [
            { from: oa.airport, to: opt.h1, ...s1 },
            { from: opt.h1, to: opt.h2, ...s2 },
            { from: opt.h2, to: da.airport, ...s3 },
          ],
          { includeGeometry, isPrimary: true }
        );
        results.set(candidate.signature, candidate);
        break;
      }
    }

    const list = [...results.values()].sort((a, b) => a.metrics.transitDays - b.metrics.transitDays);
    if (list.length > 0) {
      const minDays = list[0].metrics.transitDays;
      for (let i = 0; i < list.length; i++) {
        list[i].likelihood = i === 0 || list[i].metrics.transitDays <= minDays + SEARCH_PARAMS.airSearch.primaryBandDays ? 'primary' : 'alternative';
      }
    }
    return list;
  };
}
