import { haversineKm } from './geo.mjs';
import { SEA_AIR_TRANSFER_PROFILE, scoreRoute } from './cost-model.mjs';
import { crossesOpenSea } from './land-mask.mjs';

export const SEA_AIR_PORT_AIRPORT_MAX_KM = 60;
const ROAD_CIRCUITY = 1.25;

// Curated global sea-to-air transshipment hubs: [airportIata, preferredPortIds[]]
const SEA_AIR_HUB_WHITELIST = [
  ['DXB', ['AEJEA', 'AEPRA']],
  ['SIN', ['SGSIN']],
  ['HKG', ['HKHKG']],
  ['LAX', ['USLAX', 'USLGB']],
  ['DOH', ['QAHMD']],
  ['AMS', ['NLRTM']],
  ['IST', ['TRAMR']],
  ['JFK', ['USNYC']],
  ['PVG', ['CNSHA', 'CNYAN']],
  ['ICN', ['KRINC']],
  ['YVR', ['CAVAN']],
  ['MIA', ['USMIA']],
];

function buildEligibleHubs(graph) {
  const nodeById = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
  const activeAirports = new Set();
  for (const [u, v] of graph.airnet?.edges ?? []) {
    activeAirports.add(u);
    activeAirports.add(v);
  }
  const hasAirnet = activeAirports.size > 0;

  const hubs = [];
  for (const [airportId, portIds] of SEA_AIR_HUB_WHITELIST) {
    const airport = nodeById.get(airportId);
    if (!airport || (airport.type !== 'airport' && airport.type !== 'hub_airport')) continue;
    if (hasAirnet && !activeAirports.has(airport.id)) continue;

    for (const portId of portIds) {
      const port = nodeById.get(portId);
      if (!port || port.marnetVertexId == null) continue;
      if ((port.portTier ?? 3) > 2) continue;
      if (port.country && airport.country && port.country !== airport.country) continue;
      const transferKm = haversineKm(port.lon, port.lat, airport.lon, airport.lat);
      if (transferKm > SEA_AIR_PORT_AIRPORT_MAX_KM) continue;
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
    if (directKm < 800) return [];

    const candidates = [];
    const seenHubAirports = new Set();

    for (const { port, airport, transferKm } of hubs) {
      if (avoidSet.has(port.id) || avoidSet.has(airport.id)) continue;
      if (port.id === originNode.id || airport.id === destNode.id) continue;
      if (seenHubAirports.has(airport.id)) continue;

      const dSea = haversineKm(originNode.lon, originNode.lat, port.lon, port.lat);
      const dAir = haversineKm(airport.lon, airport.lat, destNode.lon, destNode.lat);
      if (dSea < 500 || dAir < 500) continue;
      if ((dSea + dAir) / Math.max(200, directKm) > 1.65) continue;

      const seaRoutes = routeSea(originNode, port, { avoidSet, includeGeometry });
      const seaRoute = seaRoutes.find((r) => r.originGateway.id !== port.id);
      if (!seaRoute) continue;

      const airRoutes = routeAir(airport, destNode, { avoidSet, includeGeometry });
      const airRoute = airRoutes.find((r) => r.destGateway.id !== airport.id);
      if (!airRoute) continue;

      seenHubAirports.add(airport.id);

      const transferLeg = {
        kind: 'drayage',
        mode: 'road',
        from: port.id,
        fromName: port.name_zh || port.name_en,
        to: airport.id,
        toName: airport.name_zh || airport.name_en,
        corridor: '海空联运港机换装',
        distanceKm: +(transferKm * ROAD_CIRCUITY).toFixed(1),
        ...(includeGeometry && {
          geometry: [
            [port.lon, port.lat],
            [airport.lon, airport.lat],
          ],
        }),
      };

      const legs = [...seaRoute.legs, transferLeg, ...airRoute.legs];
      const legOptions = [
        ...seaRoute.legs.map(() => ({})),
        {
          isSeaAirTransfer: true,
          reliabilityDrop: SEA_AIR_TRANSFER_PROFILE.reliabilityDrop,
        },
        ...airRoute.legs.map(() => ({})),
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

    if (deduped.length > 0) {
      const minDays = deduped[0].metrics.transitDays;
      for (let i = 0; i < deduped.length; i++) {
        deduped[i].likelihood = i === 0 || deduped[i].metrics.transitDays <= minDays + 1.5 ? 'primary' : 'alternative';
      }
    }

    return deduped;
  };
}
