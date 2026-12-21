import { SEARCH_PARAMS } from './params.mjs';
import { haversineKm } from './geo.mjs';
import { scoreRoute } from './cost-model.mjs';
import { crossesOpenSea } from './land-mask.mjs';

// Substantial sea-leg thresholds: reject short feeder sea hops followed by long-haul air
// (e.g. PVG 1547 km / 13% or SIN 2696 km / 24% on CNSNZ->KENBO) while keeping legitimate
// Middle East hubs on shorter corridors (e.g. INBOM->NLAMS via DXB 2151 km / 29%).
export const SEA_AIR_MIN_SEA_KM = SEARCH_PARAMS.seaAirSearch.minSeaKm;
export const SEA_AIR_MIN_SEA_SHARE = SEARCH_PARAMS.seaAirSearch.minSeaShare;
// Loose actual-distance detour guard: East China -> Hamburg via DXB measures ~1.82
// (legitimate sea-air corridor around Malacca/Sri Lanka), so 2.0 blocks extreme detours
// (> 2.0, e.g. CNSNZ->KENBO via IST 2.096, CNSHA->ORD via IST 2.092 / AMS 2.316) while
// sea-share, bracket, and Pareto do the rest.
export const SEA_AIR_MAX_ACTUAL_DETOUR_RATIO = SEARCH_PARAMS.seaAirSearch.maxActualDetourRatio;
const ROAD_CIRCUITY = SEARCH_PARAMS.seaSearch.roadCircuity;

function buildEligibleHubs(graph) {
  const transfers = graph.seaAirTransfers;
  if (!transfers) {
    throw new Error('Graph is missing seaAirTransfers. Rebuild it with supply-network-reference v1.2.0+ using npm run build:graph.');
  }
  const nodeById = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
  const activeAirports = new Set();
  for (const [u, v] of graph.airnet?.edges ?? []) {
    activeAirports.add(u);
    activeAirports.add(v);
  }
  const hasAirnet = activeAirports.size > 0;

  const hubs = [];
  for (const { airportId, portIds, maxDistanceKm } of transfers.hubs) {
    const routingMaxKm = Math.min(maxDistanceKm, transfers.routingMaxKm);
    const airport = nodeById.get(airportId);
    if (!airport || (airport.type !== 'airport' && airport.type !== 'hub_airport')) continue;
    if (hasAirnet && !activeAirports.has(airport.id)) continue;

    for (const portId of portIds) {
      const port = nodeById.get(portId);
      if (!port || port.marnetVertexId == null) continue;
      if ((port.portTier ?? 3) > 2) continue;
      if (port.country && airport.country && port.country !== airport.country) continue;
      const transferKm = haversineKm(port.lon, port.lat, airport.lon, airport.lat);
      if (transferKm > routingMaxKm) continue;
      if (crossesOpenSea([port.lon, port.lat], [airport.lon, airport.lat])) continue;
      hubs.push({ port, airport, transferKm: +transferKm.toFixed(1) });
      break;
    }
  }
  return hubs;
}

/**
 * Create a Phase-1 sea-to-air intermodal router (`sea-air`).
 * Combines sea leg(s) to a whitelisted port-airport transshipment hub with air leg(s) to destination.
 */
export function createSeaAirRouter(graph, { routeSea, routeAir }) {
  const hubs = buildEligibleHubs(graph);

  return function routeSeaAir(
    originNode,
    destNode,
    { avoidSet = new Set(), includeGeometry = false } = {}
  ) {
    if (!hubs.length || originNode.id === destNode.id) return [];
    const directKm = haversineKm(originNode.lon, originNode.lat, destNode.lon, destNode.lat);
    if (directKm < SEARCH_PARAMS.seaAirSearch.minDirectKm) return [];

    const bestSea = routeSea(originNode, destNode, { avoidSet, includeGeometry: false })[0] ?? null;
    const bestAir = routeAir(originNode, destNode, { avoidSet, includeGeometry: false })[0] ?? null;

    const candidates = [];
    const seenHubAirports = new Set();

    for (const { port, airport, transferKm } of hubs) {
      if (avoidSet.has(port.id) || avoidSet.has(airport.id)) continue;
      if (port.id === originNode.id || airport.id === destNode.id) continue;
      if (seenHubAirports.has(airport.id)) continue;

      const dSea = haversineKm(originNode.lon, originNode.lat, port.lon, port.lat);
      const dAir = haversineKm(airport.lon, airport.lat, destNode.lon, destNode.lat);
      if (dSea < SEARCH_PARAMS.seaAirSearch.minLegKm || dAir < SEARCH_PARAMS.seaAirSearch.minLegKm) continue;
      if ((dSea + dAir) / Math.max(200, directKm) > SEARCH_PARAMS.seaAirSearch.prefilterDetour) continue;

      const seaRoutes = routeSea(originNode, port, { avoidSet, includeGeometry });
      const seaRoute = seaRoutes.find((r) => r.originGateway.id !== port.id);
      if (!seaRoute) continue;

      const airRoutes = routeAir(airport, destNode, { avoidSet, includeGeometry });
      const airRoute = airRoutes.find((r) => r.destGateway.id !== airport.id);
      if (!airRoute) continue;

      // Actual-distance detour check (loose upper guard)
      const actualDetourRatio =
        (seaRoute.metrics.distanceKm + airRoute.metrics.distanceKm) / Math.max(200, directKm);
      if (actualDetourRatio > SEA_AIR_MAX_ACTUAL_DETOUR_RATIO) continue;

      // Substantial sea-leg check
      const transferDistKm = +(transferKm * ROAD_CIRCUITY).toFixed(1);
      const seaTrunkKm = seaRoute.legs
        .filter((l) => l.mode === 'sea')
        .reduce((sum, l) => sum + (Number(l.distanceKm) || 0), 0);
      const totalDistKm = seaRoute.metrics.distanceKm + transferDistKm + airRoute.metrics.distanceKm;
      if (
        seaTrunkKm < SEA_AIR_MIN_SEA_KM ||
        (totalDistKm > 0 && seaTrunkKm / totalDistKm < SEA_AIR_MIN_SEA_SHARE)
      ) {
        continue;
      }

      const transferLeg = {
        kind: 'drayage',
        mode: 'road',
        from: port.id,
        fromName: port.name_zh || port.name_en,
        to: airport.id,
        toName: airport.name_zh || airport.name_en,
        corridor: '海空联运港机换装',
        distanceKm: transferDistKm,
        ...(includeGeometry && {
          geometry: [
            [port.lon, port.lat],
            [airport.lon, airport.lat],
          ],
        }),
      };

      const legs = [...seaRoute.legs, transferLeg, ...airRoute.legs];
      // Reuse per-leg scoring options from seaRoute and airRoute instead of {}.
      // Overlap handling:
      // 1. Hub drayage is NOT double-counted because routeSea targets `port` directly (dest drayage = 0)
      //    and routeAir originates at `airport` directly (origin drayage = 0); transferLeg is the sole
      //    port-to-airport drayage leg (with isSeaAirTransfer: true).
      // 2. Hub fixed handling overlap: scoreRoute treats the first air trunk leg as isTransfer=true
      //    (mainLegIndex > 0), switching its fixed handling from fixedDwellDays/baseCost (1.2d / 4.0)
      //    to transferDwellDays/transferCost (0.6d / 2.5), a 0.6d / 1.5 cost reduction because
      //    air-origin acceptance/build-up is already covered by the port-to-airport transfer.
      const seaLegOptions = seaRoute.legOptions ?? seaRoute.legs.map(() => ({}));
      const airLegOptions = airRoute.legOptions ?? airRoute.legs.map(() => ({}));
      const legOptions = [
        ...seaLegOptions,
        {
          isSeaAirTransfer: true,
        },
        ...airLegOptions,
      ];

      const chokepointMap = new Map();
      for (const cp of [...(seaRoute.chokepoints ?? []), ...(airRoute.chokepoints ?? [])]) {
        if (!chokepointMap.has(cp.id)) chokepointMap.set(cp.id, cp);
      }
      const chokepoints = [...chokepointMap.values()];

      const nodeSequence = [];
      for (const id of [...(seaRoute.nodeSequence ?? []), ...(airRoute.nodeSequence ?? [])]) {
        if (nodeSequence[nodeSequence.length - 1] !== id) nodeSequence.push(id);
      }

      const metrics = scoreRoute('sea-air', legs, {
        chokepointCount: chokepoints.length,
        legOptions,
      });

      // Strict bracket dominance filter against best pure air and best pure sea
      if (
        bestAir &&
        !(metrics.transitDays > bestAir.metrics.transitDays && metrics.costIndex < bestAir.metrics.costIndex)
      ) {
        continue;
      }
      if (
        bestSea &&
        !(metrics.transitDays < bestSea.metrics.transitDays && metrics.costIndex > bestSea.metrics.costIndex)
      ) {
        continue;
      }

      seenHubAirports.add(airport.id);

      const signature = `sea-air:${seaRoute.originGateway.id}:${port.id}+${airport.id}:${airRoute.destGateway.id}`;
      candidates.push({
        mode: 'sea-air',
        modeLabel: '海空联运',
        likelihood: 'alternative',
        originGateway: seaRoute.originGateway,
        destGateway: airRoute.destGateway,
        viaHub: {
          id: airport.id,
          name: `${port.name_zh || port.name_en} / ${airport.name_zh || airport.name_en}`,
          code: airport.code ?? airport.id,
        },
        chokepoints,
        nodeSequence,
        legs,
        metrics,
        signature,
      });
    }

    candidates.sort(
      (a, b) =>
        a.metrics.transitDays - b.metrics.transitDays ||
        a.metrics.costIndex - b.metrics.costIndex ||
        a.metrics.distanceKm - b.metrics.distanceKm
    );

    const deduped = [];
    const seenSig = new Set();
    for (const item of candidates) {
      if (seenSig.has(item.signature)) continue;
      seenSig.add(item.signature);
      deduped.push(item);
    }

    for (let i = 0; i < deduped.length; i++) {
      const a = deduped[i].metrics;
      const dominated = deduped.some((other, j) => {
        if (i === j) return false;
        const b = other.metrics;
        return (
          b.transitDays <= a.transitDays &&
          b.costIndex <= a.costIndex &&
          (b.transitDays < a.transitDays || b.costIndex < a.costIndex)
        );
      });
      deduped[i].likelihood = dominated ? 'alternative' : 'primary';
    }

    return deduped;
  };
}
