import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter } from '../src/engine/router.mjs';
import { createRoadRouter } from '../src/engine/road-router.mjs';
import { createSeaRouter } from '../src/engine/sea-router.mjs';
import { createAirRouter } from '../src/engine/air-router.mjs';
import { compilePolygonRings, haversineKm, pointInBox, pointInCompiledRings } from '../src/engine/geo.mjs';
import { resolveCostParams } from '../src/engine/params.mjs';
import { estimateLegMetrics, MODE_PROFILES, withCostParams } from '../src/engine/cost-model.mjs';
import {
  SEA_AIR_MAX_ACTUAL_DETOUR_RATIO,
  SEA_AIR_MIN_SEA_KM,
  SEA_AIR_MIN_SEA_SHARE,
} from '../src/engine/sea-air-router.mjs';
import { createRouteCache } from '../src/cache/route-cache.mjs';
import { createCountryAvoidance, crossesOpenSea } from '../src/engine/land-mask.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(join(ROOT_DIR, 'data', 'compiled', 'graph.json'), 'utf8'));
const router = createRouter(graph);

test('router requires a graph rebuilt with the sea-air transfer data', () => {
  const oldGraph = { ...graph };
  delete oldGraph.seaAirTransfers;
  assert.throws(
    () => createRouter(oldGraph),
    /missing seaAirTransfers.*npm run build:graph/,
  );
});

test('compiled graph retains chokepoint sides without adding them to route results', () => {
  const hormuz = 'chokepoint:strait-of-hormuz';
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  assert.equal(nodes.get('AEJEA').sideOf[hormuz], 'inside');
  assert.equal(nodes.get('AEKLF').sideOf[hormuz], 'outside');
  assert.equal(nodes.get('EGPSD').sideOf['chokepoint:suez-canal'], 'outside');
  assert.equal(nodes.get('DJJIB').sideOf['chokepoint:bab-el-mandeb'], 'outside');
  const result = router.findRoutes({ from: 'AEJEA', to: 'AEKLF', modes: ['sea'] });
  assert.ok(result.routes.length);
  assert.doesNotMatch(JSON.stringify(result), /"sideOf"/);
});

test('An ordered via itinerary combines modes, retains legs, and applies land country avoidance', () => {
  const input = { from: 'CNSZX', to: 'AEDXB', via: 'port:TRMER', avoid: ['CP_HORMUZ'], includeGeometry: true };
  const result = router.findRoutes(input);
  assert.deepEqual(result.via, ['TRMER']);
  const route = result.routes.find((route) => route.mode === 'sea-land');
  assert.ok(route);
  assert.deepEqual(route.segments.map(({ from, to, mode }) => [from, to, mode]), [
    ['CNSNZ', 'TRMER', 'sea'], ['TRMER', 'AEDXB', 'road'],
  ]);
  assert.deepEqual(route.legs, route.segments.flatMap((segment) => segment.legs));
  assert.ok(route.legs.every(({ geometry }) => geometry?.length >= 2));
  assert.equal(route.waypoints.filter(({ role }) => role === 'via')[0].id, 'TRMER');
  assert.ok(result.routes.every(({ nodeSequence }) => !nodeSequence.includes('CP_HORMUZ')));
  const [sea, road] = route.segments.map(({ metrics }) => metrics);
  const [transfer] = route.transfers;
  assert.equal(transfer.at, 'TRMER');
  assert.equal(route.metrics.transitDays, +(sea.transitDays + road.transitDays + transfer.dwellDays).toFixed(1));
  assert.equal(route.metrics.costIndex, +(sea.costIndex + road.costIndex + transfer.costIndex).toFixed(2));

  const avoidingSyria = router.findRoutes({ ...input, avoid: ['CP_HORMUZ', 'SY'] });
  const rerouted = avoidingSyria.routes.find((route) => route.mode === 'sea-land');
  assert.ok(rerouted.segments[1].metrics.distanceKm > road.distanceKm);
  const crossesSyria = createCountryAvoidance(new Set(['SY']));
  const crossesIraq = createCountryAvoidance(new Set(['IQ']));
  assert.ok(route.segments[1].legs.some(({ geometry }) => crossesSyria(geometry)));
  assert.ok(rerouted.segments[1].legs.every(({ geometry }) => !crossesSyria(geometry)));
  assert.ok(rerouted.segments[1].legs.some(({ geometry }) => crossesIraq(geometry)));
  const avoidingBoth = router.findRoutes({ ...input, avoid: ['CP_HORMUZ', 'SY', 'IQ'] });
  assert.ok(avoidingBoth.routes.length > 0);
  assert.ok(avoidingBoth.routes.every((route) => !route.segments.some(({ mode }) => mode === 'road' || mode === 'rail')));

  const avoidingMalacca = router.findRoutes({ ...input, modes: ['sea', 'road'], avoid: ['CP_HORMUZ', 'CP_MALACCA'] });
  assert.ok(avoidingMalacca.routes.some((route) => route.mode === 'sea-land'));
  assert.ok(avoidingMalacca.routes.every(({ nodeSequence }) => !nodeSequence.includes('CP_MALACCA')));

  const compare = router.compareDisruption(input);
  assert.deepEqual(compare.viaRoutes, result.routes);
  const builtIn = compare.alternatives.find((route) => route.destGateway.id === 'AEKLF');
  assert.equal(builtIn.metrics.transitDays, 14.9);
  assert.equal(builtIn.metrics.costIndex, 11.78);
  const { via, viaRoutes, ...originalCompareFields } = compare;
  assert.deepEqual(originalCompareFields, router.compareDisruption({ ...input, via: [] }));
});

test('Via accepts endpoint aliases, keeps waypoint order, and validates each node', () => {
  for (const q of ['土耳其', '梅尔辛', '土耳其梅尔辛']) {
    assert.ok(router.searchNodes(q).some(({ id, country }) => id === 'TRMER' && country === 'TR'), q);
  }
  const input = { from: 'CNSZX', to: 'AEDXB', via: ['梅尔辛', 'AEKLF'], modes: ['sea', 'road'] };
  const result = router.findRoutes(input);
  assert.deepEqual(result.via, ['TRMER', 'AEKLF']);
  assert.ok(result.routes.length > 0);
  for (const { segments } of result.routes) {
    assert.deepEqual(segments.map(({ to }) => to), ['TRMER', 'AEKLF', 'AEDXB']);
  }
  assert.deepEqual(result, router.findRoutes({ ...input, via: 'TRMER,AEKLF' }));
  assert.throws(() => router.findRoutes({ ...input, via: ['TRMER', 'UNKNOWN_VIA'] }),
    { message: 'Unknown via node: UNKNOWN_VIA', statusCode: 400 });
  assert.deepEqual(router.findRoutes({ ...input, via: ['TRMER'], avoid: 'TRMER' }).routes, []);
});

test('Node IDs reuse ISO-3166-1, IATA, and UN/LOCODE standard codes without synthetic prefixes', () => {
  const badPrefixes = /^(UNLOC_|IATA_|CITY_|PORT_|AP_|CTY_)/;
  const badIds = graph.nodes.filter((n) => badPrefixes.test(n.id)).map((n) => n.id);
  assert.deepEqual(badIds, []);

  assert.equal(router.resolveNode('CNSNZ')?.id, 'CNSNZ');
  assert.equal(router.resolveNode('NLRTM')?.id, 'NLRTM');
  assert.equal(router.resolveNode('SZX')?.id, 'SZX');
  assert.equal(router.resolveNode('CN')?.id, 'CN');

  // Reference IDs (<kind>:<code>) resolve cleanly to canonical engine IDs
  assert.equal(router.resolveNode('city:CNSNZ')?.id, 'CNSNZ');
  assert.equal(router.resolveNode('port:CNYTN')?.id, 'CNYTN');
  assert.equal(router.resolveNode('airport:SZX')?.id, 'SZX');
  assert.equal(router.resolveNode('country:CN')?.id, 'CN');
  assert.equal(router.resolveNode('chokepoint:strait-of-hormuz')?.id, 'CP_HORMUZ');
  assert.equal(router.resolveNode('airspace:russia')?.id, 'AS_RUSSIA');

  // Industry alternate UN/LOCODE aliases resolve cleanly to canonical standard IDs
  assert.equal(router.resolveNode('CNSZX')?.id, 'CNSNZ');
  assert.equal(router.resolveNode('CNCAN')?.id, 'CNGGZ');
  assert.equal(router.resolveNode('IDBTH')?.id, 'IDBTM');
  assert.equal(router.resolveNode('CITY_SZ'), null);
  assert.equal(router.resolveNode('PORT_YANTIAN'), null);
  assert.equal(router.resolveNode('AP_SZX'), null);
  assert.equal(router.resolveNode('RAIL_DUISBURG'), null);
  assert.ok(graph.nodes.every((n) => !('legacyIds' in n)));

  // Decoupled clean geographic names
  assert.equal(router.resolveNode('CP_CAPE')?.name_zh, '好望角');
  assert.equal(router.resolveNode('AS_MIDEAST')?.name_zh, '中东空域');
  assert.equal(router.resolveNode('AS_GULF')?.name_zh, '海湾与沙特空域');
  assert.equal(router.resolveNode('CNALA')?.name_zh, '阿拉山口');
});

test('CNSNZ -> NLAMS returns Suez sea, Cape sea detour, air, and China-Europe rail', () => {
  const res = router.findRoutes({
    from: 'CNSNZ',
    to: 'NLAMS',
    maxRoutes: 12,
    includeGeometry: true,
  });

  assert.equal(res.origin.id, 'CNSNZ');
  assert.equal(res.origin.refId, 'city:CNSNZ');
  assert.equal(res.destination.id, 'NLAMS');

  const seaRoutes = res.routes.filter((r) => r.mode === 'sea');
  const airRoutes = res.routes.filter((r) => r.mode === 'air');
  const railRoutes = res.routes.filter((r) => r.mode === 'rail');

  assert.ok(seaRoutes.length >= 2, 'should generate multiple sea options');
  assert.ok(
    seaRoutes.some((r) => r.chokepoints.some((c) => c.id === 'CP_SUEZ')),
    'primary sea should cross CP_SUEZ'
  );
  assert.ok(
    seaRoutes.some((r) => r.destGateway.id === 'NLRTM'),
    'should route via Rotterdam (NLRTM)'
  );
  assert.ok(
    seaRoutes.some((r) => r.chokepoints.some((c) => c.id === 'CP_CAPE')),
    'alternative sea should detour via CP_CAPE'
  );
  assert.ok(airRoutes.length >= 1, 'should include air options');
  assert.ok(
    railRoutes.some((r) =>
      r.chokepoints.some((c) => c.id === 'CNALA' || c.id === 'RB_KHORGOS')
    ),
    'should include China-Europe rail via CNALA or RB_KHORGOS'
  );
  assert.ok(seaRoutes[0].legs.every((l) => Array.isArray(l.geometry) && l.geometry.length >= 2));
  assert.ok(Array.isArray(seaRoutes[0].waypoints) && seaRoutes[0].waypoints.length >= 4);
  assert.equal(seaRoutes[0].waypoints[0].role, 'origin');
  assert.equal(seaRoutes[0].waypoints[seaRoutes[0].waypoints.length - 1].role, 'destination');
  assert.ok(seaRoutes[0].waypoints.some((w) => w.role === 'chokepoint' && w.id === 'CP_SUEZ'));
});

test('CNSNZ -> AEDXB with avoid CP_HORMUZ uses Jebel Ali as baseline and bypasses via east-coast port', () => {
  const cmp = router.compareDisruption({
    from: '深圳',
    to: '迪拜',
    avoid: ['CP_HORMUZ'],
    maxRoutes: 10,
  });

  assert.equal(cmp.origin.id, 'CNSNZ');
  assert.equal(cmp.destination.id, 'AEDXB');

  const baseSea = cmp.baseline.filter((r) => r.mode === 'sea');
  assert.ok(baseSea.length >= 2, 'should have baseline sea routes');
  assert.equal(baseSea[0].destGateway.id, 'AEJEA', 'primary baseline port for Dubai should be Jebel Ali (AEJEA)');
  assert.ok(
    baseSea[0].chokepoints.some((c) => c.id === 'CP_HORMUZ'),
    'primary baseline for Dubai should cross CP_HORMUZ'
  );
  assert.ok(
    !baseSea.some((r) => r.destGateway.id === 'AEMSA'),
    'should not surface minor bulk port AEMSA when major hubs exist'
  );

  assert.ok(
    cmp.affected.some((r) => r.chokepoints.some((c) => c.id === 'CP_HORMUZ')),
    'baseline should cross CP_HORMUZ'
  );
  const altSea = cmp.alternatives.filter((r) => r.mode === 'sea');
  assert.ok(altSea.length >= 1, 'should discover sea port outside Hormuz');
  assert.ok(
    ['AEKLF', 'AEFJR'].includes(altSea[0].destGateway.id),
    `expected UAE east-coast bypass port, got ${altSea[0].destGateway.id}`
  );
  assert.ok(
    altSea.every((r) => !r.chokepoints.some((c) => c.id === 'CP_HORMUZ')),
    'surviving sea route must not cross CP_HORMUZ'
  );
  assert.ok(Number.isFinite(altSea[0].deltaDays), `expected numeric deltaDays, got ${altSea[0].deltaDays}`);
  assert.ok(altSea[0].costMultiplier > 0, `expected positive costMultiplier on detour, got ${altSea[0].costMultiplier}`);
});

test('Major destination cities select realistic primary maritime hubs', () => {
  const lonSea = router.findRoutes({ from: 'CNSZX', to: 'GBLON', modes: ['sea'], maxRoutes: 6 }).routes;
  assert.equal(lonSea[0].destGateway.id, 'GBLGP', 'London primary gateway should be London Gateway (GBLGP)');

  const ruhSea = router.findRoutes({ from: 'CNSZX', to: 'SARUH', modes: ['sea'], maxRoutes: 6 }).routes;
  assert.equal(ruhSea[0].destGateway.id, 'SADMM', 'Riyadh primary gateway should be Dammam rail corridor (SADMM)');
});

test('Trans-Pacific CNSZX -> MXMEX crosses antimeridian cleanly and offers Panama east-coast option', () => {
  const res = router.findRoutes({
    from: 'CNSZX',
    to: 'MXMEX',
    modes: ['sea', 'air'],
    maxRoutes: 10,
  });

  const seaRoutes = res.routes.filter((r) => r.mode === 'sea');
  assert.ok(seaRoutes.length >= 2);
  const pacificDirect = seaRoutes[0];
  assert.ok(pacificDirect.metrics.distanceKm < 16500, `Expected trans-Pacific < 16500km, got ${pacificDirect.metrics.distanceKm}`);
  assert.ok(
    seaRoutes.some((r) => r.chokepoints.some((c) => c.id === 'CP_PANAMA')),
    'should also provide Atlantic gateway via CP_PANAMA'
  );
});

test('AS_RUSSIA avoidance retains the SZX -> AMS nonstop with an estimated detour', () => {
  const res = router.findRoutes({
    from: 'SZX',
    to: 'AMS',
    modes: ['air'],
    avoid: ['AS_RUSSIA'],
    maxRoutes: 6,
  });

  const nonstop = res.routes.find((route) => route.signature === 'air:SZX:DIRECT:AMS');
  assert.equal(nonstop?.detourEstimated, true);
  for (const r of res.routes) {
    assert.ok(
      !r.chokepoints.some((c) => c.id === 'AS_RUSSIA'),
      `Route ${r.routeId} still crossed AS_RUSSIA`
    );
  }
});

test('Node avoidance flags affected baselines and reroutes gateways and land crossings', () => {
  const cases = [
    { mode: 'sea', to: 'NLAMS', id: 'NLRTM' },
    { mode: 'air', to: 'NLAMS', id: 'SZX' },
    { mode: 'rail', to: 'NLAMS', id: 'CNALA' },
    { mode: 'road', to: 'HKHKG', id: 'BORDER_SZ_HK' },
  ];
  const from = 'CNSNZ';
  for (const { mode, to, id } of cases) {
    const result = router.compareDisruption({ from, to, modes: [mode], avoid: [from, to, id] });
    assert.deepEqual(result.avoid, [id]);
    const throughNode = result.baseline.filter((route) => route.nodeSequence.includes(id));
    assert.ok(throughNode.length > 0, `Expected a baseline through ${id}`);
    assert.deepEqual(result.affected.map((route) => route.routeId), throughNode.map((route) => route.routeId));
    const alternatives = [...result.alternatives, ...result.landSubstitutions];
    assert.ok(alternatives.length > 0, `Expected a route avoiding ${id}`);
    for (const { nodeSequence } of alternatives) {
      assert.equal(nodeSequence[0], from);
      assert.equal(nodeSequence.at(-1), to);
      assert.ok(!nodeSequence.includes(id), `Rerouted path still uses ${id}`);
    }
  }
});

test('Single-source sea search resumes through a prior destination and isolates closures', () => {
  const nodes = [0, 1, 2, 3].map(id => ({
    id: 'PORT' + id, type: 'port', marnetVertexId: id, lon: id, lat: 0,
  }));
  const edges = [0, 1, 2].map(id => ({
    id, u: id, v: id + 1, distanceKm: 112, coords: [[id, 0], [id + 1, 0]],
    passage: id === 1 ? 'CP_TEST' : null,
  }));
  const sea = createSeaRouter({nodes, marnet: {vertices: nodes, edges}});
  const [a, b, c, d] = nodes;
  const blocked = {avoidSet: new Set(['CP_TEST'])};
  assert.equal(sea(a,b)[0].metrics.distanceKm,112);
  assert.deepEqual(sea(a,d,blocked),[]);
  assert.equal(sea(a,d)[0].metrics.distanceKm,336);
  assert.equal(sea(a,c,{includeGeometry:true})[0].legs[0].distanceKm,224);
  assert.equal(sea(a,b,blocked)[0].metrics.distanceKm,112);
  assert.equal(sea(d,b)[0].metrics.distanceKm,224);
});

test('Road network fallback exposes and avoids a traversed border vertex', () => {
  const via = { id: 'BORDER', type: 'border', roadVertexId: 1 };
  const from = { id: 'FROM', lon: 0, lat: 0, roadVertexId: 0 };
  const to = { id: 'TO', lon: 2, lat: 0, roadVertexId: 2 };
  const { findRoadPath } = createRoadRouter({
    nodes: [from, via, to],
    roadnet: {
      vertices: [0, 1, 2].map((id) => ({ id, lon: id, lat: 0, comp: 0 })),
      edges: [
        { u: 0, v: 1, distanceKm: 112 },
        { u: 1, v: 2, distanceKm: 112 },
        { u: 0, v: 2, distanceKm: 260 },
      ],
    },
  });
  assert.deepEqual(findRoadPath(from, to).viaNodes, [via.id]);
  assert.equal(findRoadPath(from, to, { maxRoadKm: 200 }), null);
  assert.equal(findRoadPath(from, to, { blocksCountryPath: () => true }), null);
  assert.equal(findRoadPath({ ...from, roadSnapKm: 5 }, to).distanceKm, 230);
  findRoadPath(from, to).viaNodes.pop();
  assert.deepEqual(findRoadPath(from, to).viaNodes, [via.id]);
  const detour = findRoadPath(from, to, { avoidSet: new Set([via.id]) });
  assert.deepEqual(detour.viaNodes, []);
  assert.equal(detour.distanceKm, 260);
});

test('Two-tier cache serves memory hit and persists across fresh SQLite instances', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mmr-cache-'));
  const dbPath = join(tempDir, 'cache.sqlite');

  try {
    const cache1 = createRouteCache({ dbPath, graphVersion: graph.graphVersion });
    const params = {
      from: 'CNSZX',
      to: 'NLAMS',
      modes: ['sea', 'air'],
      avoid: [],
      maxRoutes: 6,
      includeGeometry: false,
    };

    const first = await cache1.getOrCompute('routes', params, () => router.findRoutes(params));
    assert.equal(first.cache.hit, false);
    assert.equal(first.cache.layer, 'compute');

    const second = await cache1.getOrCompute('routes', params, () => {
      throw new Error('Should not recompute on memory hit');
    });
    assert.equal(second.cache.hit, true);
    assert.equal(second.cache.layer, 'memory');
    cache1.close();

    const cache2 = createRouteCache({ dbPath, graphVersion: graph.graphVersion });
    const third = await cache2.getOrCompute('routes', params, () => {
      throw new Error('Should not recompute on SQLite hit');
    });
    assert.equal(third.cache.hit, true);
    assert.equal(third.cache.layer, 'sqlite');
    assert.equal(third.value.routes.length, first.value.routes.length);
    cache2.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('selectGatewayPorts excludes ports separated by open sea (e.g. IRKIH -> AEDXB)', () => {
  const dxbSea = router.findRoutes({ from: 'CNSZX', to: 'AEDXB', modes: ['sea'], maxRoutes: 8 }).routes;
  assert.ok(dxbSea.some((r) => r.destGateway.id === 'AEJEA'));
  assert.ok(dxbSea.some((r) => r.destGateway.id === 'AEKLF'));
  assert.ok(!dxbSea.some((r) => r.destGateway.id === 'IRKIH'), 'should not route Dubai via Kish Island across Persian Gulf');

  const kwiSea = router.findRoutes({ from: 'CNSZX', to: 'KWKWI', modes: ['sea'], maxRoutes: 8 }).routes;
  assert.ok(!kwiSea.some((r) => r.destGateway.id === 'IRMRX'), 'should not route Kuwait via Bandar Mahshahr across sea');

  const jktSea = router.findRoutes({ from: 'CNSZX', to: 'IDJKT', modes: ['sea'], maxRoutes: 8 }).routes;
  assert.ok(!jktSea.some((r) => r.destGateway.id === 'IDPJG'), 'should not route Jakarta via Panjang across Sunda Strait');

  const dohSea = router.findRoutes({ from: 'CNSZX', to: 'QADOH', modes: ['sea'], maxRoutes: 8 }).routes;
  assert.ok(!dohSea.some((r) => r.destGateway.id === 'SADMM'), 'should not route Doha via Dammam across Gulf waters');

  const mctSea = router.findRoutes({ from: 'CNSNZ', to: 'OMMCT', modes: ['sea'], maxRoutes: 8, includeGeometry: true }).routes;
  assert.equal(mctSea[0].destGateway.id, 'OMSTQ');
  const sohViaMct = mctSea.find((r) => r.destGateway.id === 'OMSOH');
  if (sohViaMct) {
    const dray = sohViaMct.legs[sohViaMct.legs.length - 1];
    assert.ok(dray.geometry.length >= 4, 'coastal corridor should use curved overland polyline');
    for (let i = 1; i < dray.geometry.length; i++) {
      assert.equal(crossesOpenSea(dray.geometry[i - 1], dray.geometry[i]), false);
    }
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const pt = (id) => [nodeById.get(id).lon, nodeById.get(id).lat];
  assert.equal(crossesOpenSea(pt('IRKIH'), pt('AEDXB')), true);
  assert.equal(crossesOpenSea(pt('IDPJG'), pt('IDJKT')), true);
  assert.equal(crossesOpenSea(pt('OMSOH'), pt('OMMCT')), true);
  assert.equal(crossesOpenSea(pt('AEKLF'), pt('AEDXB')), false);
  assert.equal(crossesOpenSea(pt('AEJEA'), pt('AEDXB')), false);
  assert.equal(crossesOpenSea(pt('HKHKG'), pt('CNSNZ')), false);

  for (const [from, to] of [
    ['AEDXB', 'IRKIH'],
    ['AEDXB', 'IRBND'],
    ['DJJIB', 'YEADE'],
  ]) {
    const roadRes = router.findRoutes({ from, to, modes: ['road'], maxRoutes: 4 });
    assert.equal(roadRes.routes.length, 0, `expected no direct cross-sea road route for ${from} -> ${to}`);
  }

  // KWKWI -> IRMRX is connected overland around Iraq/Shatt al-Arab (not 167.8 km across sea)
  const kwiMrx = router.findRoutes({ from: 'KWKWI', to: 'IRMRX', modes: ['road'], includeGeometry: true }).routes;
  if (kwiMrx.length > 0) {
    assert.ok(kwiMrx[0].metrics.distanceKm > 220);
    assert.ok(kwiMrx[0].legs[0].geometry.length >= 4);
  }

  const dohDmm = router.findRoutes({ from: 'QADOH', to: 'SADMM', modes: ['road'], maxRoutes: 4 }).routes;
  assert.equal(dohDmm.length, 1);
  assert.ok(dohDmm[0].chokepoints.some((c) => c.id === 'BORDER_SALWA'));

  const overlandRoad = router.findRoutes({ from: 'AEDXB', to: 'AEKLF', modes: ['road'], maxRoutes: 4 });
  assert.equal(overlandRoad.routes.length, 1);

  for (const to of ['AEDXB', 'OMMCT', 'DJJIB']) {
    const airRes = router.findRoutes({ from: 'CNSZX', to, modes: ['air'], includeGeometry: true });
    for (const r of airRes.routes) {
      for (const leg of r.legs) {
        if (leg.mode === 'road' && leg.geometry?.length === 2) {
          assert.equal(crossesOpenSea(leg.geometry[0], leg.geometry[1]), false);
        }
      }
    }
  }
});

test('3-tier port hierarchy, cross-border friction, and MEA landbridge corridors work end-to-end', () => {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('AEJEA')?.portTier, 1);
  assert.equal(byId.get('AEKLF')?.portTier, 2);
  assert.equal(byId.get('OMSOH')?.portTier, 2);
  assert.equal(byId.get('QAHMD')?.portTier, 2);

  // Cross-border Sohar -> Dubai incurs GCC border friction vs domestic Khor Fakkan -> Dubai
  const domestic = router.findRoutes({ from: 'AEKLF', to: 'AEDXB', modes: ['road'], maxRoutes: 4 }).routes[0];
  const crossBorder = router.findRoutes({ from: 'OMSOH', to: 'AEDXB', modes: ['road'], maxRoutes: 4 }).routes[0];
  assert.ok(domestic && crossBorder);
  assert.ok(crossBorder.chokepoints.some((c) => c.id === 'BORDER_HATTA'));
  assert.ok(crossBorder.metrics.transitDays > domestic.metrics.transitDays);
  assert.ok(crossBorder.metrics.costIndex > domestic.metrics.costIndex);

  // Red Sea (Jeddah) -> Gulf cities via Saudi landbridge
  const jedDoh = router.findRoutes({ from: 'SAJED', to: 'QADOH', modes: ['road', 'rail'], maxRoutes: 4 }).routes;
  assert.ok(jedDoh.some((r) => r.chokepoints.some((c) => c.id === 'BORDER_SALWA')));
  const jedKwi = router.findRoutes({ from: 'SAJED', to: 'KWKWI', modes: ['road', 'rail'], maxRoutes: 4 }).routes;
  assert.ok(jedKwi.some((r) => r.chokepoints.some((c) => c.id === 'BORDER_KHAFJI')));

  // East Africa SGR rail & landlocked multi-hop corridor (Kampala -> Mombasa)
  const nboSea = router.findRoutes({ from: 'CNSZX', to: 'KENBO', modes: ['sea'], maxRoutes: 4 }).routes;
  assert.equal(nboSea[0].destGateway.id, 'KEMBA');
  const klaSea = router.findRoutes({ from: 'CNSZX', to: 'UGKLA', modes: ['sea'], maxRoutes: 4 }).routes;
  assert.equal(klaSea[0].destGateway.id, 'KEMBA');
});

test('Global roadnet routes overland around Bohai Bay for Weihai -> Dalian (CNWEI -> CNDLC)', () => {
  const res = router.findRoutes({
    from: 'CNWEI',
    to: 'CNDLC',
    modes: ['road'],
    includeGeometry: true,
  });
  assert.equal(res.routes.length, 1);
  const route = res.routes[0];
  assert.equal(route.mode, 'road');
  assert.ok(
    route.metrics.distanceKm >= 1100 && route.metrics.distanceKm <= 2000,
    `expected Bohai Bay overland detour (~1100-2000 km), got ${route.metrics.distanceKm}`
  );
  const geom = route.legs[0].geometry;
  assert.ok(geom.length >= 10, `expected detailed overland polyline, got ${geom.length} points`);
  assert.equal(crossesOpenSea(geom[0], geom[geom.length - 1]), true);
  assert.ok(geom.some(([lon, lat]) => lon < 118.5 && lat > 38.8), 'should detour west/north around Bohai Bay');
});

test('USLAX to DEHAM returns sea and air routes with default modes', () => {
  const { routes } = router.findRoutes({ from: 'USLAX', to: 'DEHAM' });

  assert.ok(routes.some((route) => route.mode === 'sea' && route.chokepoints.some(({ id }) => id === 'CP_PANAMA')));
  assert.ok(routes.some((route) => route.mode === 'air'));
});

test('Air gateways skip airports without scheduled routes before ranking candidates', () => {
  const { routes } = router.findRoutes({ from: 'CAMID', to: 'DEHAM', modes: ['air'] });

  assert.ok(routes.some((route) => route.originGateway.id === 'YYZ'));
});

test('Real airnet prevents fake nonstops and supports airspace estimation and ANC tech-stops', () => {
  // No fake non-stop to Entebbe (Uganda) or Bogota (Colombia)
  const klaAir = router.findRoutes({ from: 'CNSZX', to: 'UGKLA', modes: ['air'], maxRoutes: 6 }).routes;
  assert.ok(klaAir.length >= 1);
  assert.ok(klaAir.every((r) => r.legs.filter((l) => l.mode === 'air').length >= 2), 'CNSZX -> UGKLA should require transfer');
  assert.ok(klaAir.some((r) => ['DXB', 'ADD', 'DOH', 'RUH'].includes(r.viaHub?.id)));

  const bogAir = router.findRoutes({ from: 'CNSZX', to: 'COBOG', modes: ['air'], maxRoutes: 6 }).routes;
  assert.ok(bogAir.length >= 1);
  assert.ok(bogAir.every((r) => r.legs.filter((l) => l.mode === 'air').length >= 2), 'CNSZX -> COBOG should require transfer');

  const amsAir = router.findRoutes({ from: 'CNSZX', to: 'NLAMS', modes: ['air'], maxRoutes: 6 }).routes;
  assert.ok(amsAir.some((r) => r.legs.filter((l) => l.mode === 'air').length === 1));

  const amsAvoidRu = router.findRoutes({ from: 'CNSZX', to: 'NLAMS', modes: ['air'], avoid: ['AS_RUSSIA'], maxRoutes: 6 }).routes;
  assert.ok(amsAvoidRu.length >= 1);
  assert.ok(amsAvoidRu.every((r) => !r.chokepoints.some((c) => c.id === 'AS_RUSSIA')));
  assert.ok(amsAvoidRu[0].metrics.distanceKm > amsAir[0].metrics.distanceKm);

  // Middle East airspace is omitted from exposed chokepoints when avoided.
  const caiAvoidMe = router.findRoutes({ from: 'CNSZX', to: 'EGCAI', modes: ['air'], avoid: ['AS_MIDEAST'], maxRoutes: 6 }).routes;
  assert.ok(caiAvoidMe.length >= 1);
  assert.ok(caiAvoidMe.every((r) => !r.chokepoints.some((c) => c.id === 'AS_MIDEAST')));

  // Excluding both airspaces from reported exposure still allows Cairo routes.
  const caiAvoidBoth = router.findRoutes({ from: 'CNSZX', to: 'EGCAI', modes: ['air'], avoid: ['AS_MIDEAST', 'AS_GULF'], maxRoutes: 6 }).routes;
  assert.ok(caiAvoidBoth.length >= 1);
  assert.ok(caiAvoidBoth.every((r) => !r.chokepoints.some((c) => c.id === 'AS_MIDEAST' || c.id === 'AS_GULF')));

  // SZX -> ORD includes ANC refueling tech-stop
  const ordAir = router.findRoutes({ from: 'SZX', to: 'ORD', modes: ['air'], maxRoutes: 6 }).routes;
  assert.ok(ordAir.some((r) => r.viaHub?.id === 'ANC'), 'SZX -> ORD should include Anchorage tech-stop');
});

test('Reference IDs (<kind>:<code>) normalize cleanly in from/to and avoid', () => {
  assert.deepEqual(
    router.resolveAvoid(['chokepoint:strait-of-hormuz', 'airspace:russia', 'CP_HORMUZ']),
    ['CP_HORMUZ', 'AS_RUSSIA']
  );

  const res = router.findRoutes({
    from: 'city:CNSNZ',
    to: 'city:AEDXB',
    modes: ['sea'],
    avoid: ['chokepoint:strait-of-hormuz'],
    maxRoutes: 6,
  });
  assert.equal(res.origin.id, 'CNSNZ');
  assert.equal(res.destination.id, 'AEDXB');
  assert.deepEqual(res.avoid, ['CP_HORMUZ']);
  assert.ok(res.routes.length >= 1);
  assert.ok(res.routes.every((r) => !r.chokepoints.some((c) => c.id === 'CP_HORMUZ')));
});

test('Country-name search surfaces major hubs/airports/cities and routes to country air hub', () => {
  for (const q of ['埃及', 'Egypt']) {
    const nodes = router.searchNodes({ q, endpoint: true, limit: 8 });
    assert.ok(nodes.length >= 2, `expected results for ${q}`);
    assert.ok(nodes.every((n) => n.type !== 'country'));
    assert.ok(nodes.some((n) => n.id === 'EGCAI'), `expected EGCAI for ${q}`);
    assert.ok(nodes.some((n) => n.id === 'CAI'), `expected CAI for ${q}`);
  }

  const egAirports = router.searchNodes({ q: '埃及', type: 'airport', endpoint: true, limit: 5 });
  assert.equal(egAirports[0]?.id, 'CAI');

  const compound = router.searchNodes({ q: '埃及开罗', endpoint: true, limit: 5 });
  assert.ok(compound.some((n) => n.id === 'EGCAI' || n.id === 'CAI'));

  const airToEgypt = router.findRoutes({ from: 'CNSNZ', to: '埃及', modes: ['air'], maxRoutes: 4 });
  assert.equal(airToEgypt.destination.id, 'EG');
  assert.ok(airToEgypt.routes.length >= 1);
  assert.equal(airToEgypt.routes[0].destGateway.id, 'CAI');

  const seaToEgypt = router.findRoutes({ from: 'CNSZX', to: '埃及', modes: ['sea'], maxRoutes: 8 });
  assert.equal(seaToEgypt.destination.id, 'EG');
  assert.ok(seaToEgypt.routes.length >= 1);
  assert.ok(
    seaToEgypt.routes.some((r) => ['EGPSD', 'EGALY', 'EGDAM'].includes(r.destGateway.id)),
    `expected Tier 1/2 Egyptian gateway (EGPSD/EGALY/EGDAM), got ${seaToEgypt.routes.map((r) => r.destGateway.id).join(', ')}`
  );
  assert.equal(seaToEgypt.routes[0].destGateway.id, 'EGPSD');
  assert.equal(seaToEgypt.routes[0].nodeSequence[0], 'CNSNZ');
  assert.equal(seaToEgypt.routes[0].nodeSequence.at(-1), 'EG');

  const seaToLandlocked = router.findRoutes({ from: 'CNSZX', to: 'CH', modes: ['sea'], maxRoutes: 4 });
  assert.equal(seaToLandlocked.destination.id, 'CH');
  assert.ok(seaToLandlocked.routes.length >= 1, 'landlocked country should still resolve via fallback ports');

  const airToUS = router.findRoutes({ from: 'NLAMS', to: 'US', modes: ['air'], maxRoutes: 6 });
  assert.ok(
    airToUS.routes.some((r) => ['JFK', 'EWR', 'ORD', 'IAD'].includes(r.destGateway.id)),
    `expected NLAMS -> US to include East Coast/Midwest hub (e.g. JFK), got ${airToUS.routes.map((r) => r.destGateway.id).join(', ')}`
  );
  const airToCN = router.findRoutes({ from: 'NLAMS', to: 'CN', modes: ['air'], maxRoutes: 6 });
  assert.ok(
    airToCN.routes.some((r) => ['PVG', 'PEK'].includes(r.destGateway.id)),
    `expected NLAMS -> CN to include PVG or PEK, got ${airToCN.routes.map((r) => r.destGateway.id).join(', ')}`
  );
});

test('Regional origin airports can connect 1-stop via domestic hubs without regressing major trunk routes', () => {
  const regional = router.findRoutes({ from: 'HSC', to: 'JFK', modes: ['air'], maxRoutes: 6 });
  assert.ok(regional.routes.length >= 1, 'expected HSC -> JFK to find 1-stop air route via domestic hub');
  assert.ok(
    regional.routes.some((r) => r.viaHub?.id === 'PVG' || r.viaHub?.id === 'CAN' || r.viaHub?.id === 'PEK'),
    `expected domestic hub transfer for HSC -> JFK, got ${regional.routes.map((r) => r.viaHub?.id).join(', ')}`
  );
});

test('Default Ukraine and user avoidance estimate airborne distance with additive factors', () => {
  const nonstop = (from, to, avoid = []) => router.findRoutes({
    from, to, modes: ['air'], avoid, includeGeometry: true,
  }).routes.find((route) => route.signature === `air:${from}:DIRECT:${to}`);

  const baseline = nonstop('WAW', 'DXB');
  const disrupted = nonstop('WAW', 'DXB', ['AS_RUSSIA']);
  const directKm = (a, b) => haversineKm(a.lon, a.lat, b.lon, b.lat);
  const wawDxbKm = directKm(router.resolveNode('WAW'), router.resolveNode('DXB'));
  assert.equal(baseline.detourReason, '绕飞乌克兰冲突空域');
  assert.deepEqual(baseline.detouredAround, ['AS_UKRAINE']);
  assert.equal(baseline.legs[0].distanceKm, +(wawDxbKm * 1.05).toFixed(1));
  assert.equal(disrupted.detourEstimated, true);
  assert.equal(disrupted.detourReason, '空域绕飞（估算）');
  assert.deepEqual(disrupted.detouredAround, ['AS_UKRAINE', 'AS_RUSSIA']);
  assert.equal(disrupted.legs[0].distanceKm, +(wawDxbKm * 1.20).toFixed(1));
  assert.deepEqual(disrupted.legs[0].geometry, baseline.legs[0].geometry);

  for (const [from, to] of [['FRA', 'PVG'], ['HND', 'LHR']]) {
    assert.equal(nonstop(from, to, ['AS_RUSSIA'])?.detourReason, '空域绕飞（估算）');
  }
  for (const [from, to] of [['ARN', 'IST'], ['GDN', 'IST'], ['DXB', 'KRK']]) {
    assert.ok(nonstop(from, to), `expected ${from} -> ${to} nonstop`);
  }

  const domestic = nonstop('AER', 'SVO');
  assert.ok(domestic);
  assert.equal(domestic.detourReason, undefined);
  assert.equal(domestic.legs[0].distanceKm,
    +directKm(router.resolveNode('AER'), router.resolveNode('SVO')).toFixed(1));

  for (const id of ['WAW', 'DXB', 'PL', 'AE']) {
    assert.equal(router.findRoutes({ from: 'WAW', to: 'DXB', modes: ['air'], avoid: [id] }).routes.length, 0);
  }
});

test('Airspace passages follow first encounter in each direction of a cached airport pair', () => {
  const from = { id: 'AAA', type: 'airport', country: 'AA', lon: 0, lat: 0 };
  const to = { id: 'BBB', type: 'airport', country: 'BB', lon: 12, lat: 0 };
  const space = (id, ...bounds) => ({
    id, detourFactor: 1.1,
    boxes: bounds.map(([minLon, maxLon]) => ({ minLon, maxLon, minLat: -1, maxLat: 1 })),
  });
  const routeAir = createAirRouter({
    nodes: [from, to],
    airnet: { edges: [['AAA', 'BBB']] },
    chokepoints: { airspaces: [space('C', [9, 10]), space('B', [4, 5]), space('A', [2, 3], [7, 8])] },
  });
  const [forward] = routeAir(from, to, { includeGeometry: true });
  const [backward] = routeAir(to, from, { includeGeometry: true });
  assert.deepEqual(forward.legs[0].passages, ['A', 'B', 'C']);
  assert.deepEqual(backward.legs[0].passages, ['C', 'A', 'B']);
  assert.deepEqual(forward.nodeSequence, ['AAA', 'A', 'B', 'C', 'BBB']);
  assert.deepEqual(backward.legs[0].geometry, forward.legs[0].geometry.toReversed());
});

test('Every airnet edge yields a nonstop exactly when its endpoints and range permit it', (t) => {
  const routeAir = createAirRouter(graph);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const scenarios = [[], ['AS_RUSSIA'], ['AS_MIDEAST', 'AS_GULF']];
  for (const ids of scenarios) {
    const avoidSet = new Set(ids);
    const restricted = graph.chokepoints.airspaces
      .filter(({ id }) => avoidSet.has(id))
      .map((as) => ({ ...as, rings: compilePolygonRings(as.polygons ?? []) }));
    const excludedAirports = new Set(graph.nodes.filter(({ id, country, lon, lat }) =>
      avoidSet.has(id) || avoidSet.has(country) || restricted.some(({ rings, boxes }) =>
        rings.length ? pointInCompiledRings([lon, lat], rings) : boxes.some((box) => pointInBox([lon, lat], box))
      )
    ).map(({ id }) => id));

    let eligible = 0;
    for (const [u, v] of graph.airnet.edges) {
      const from = nodes.get(u);
      const to = nodes.get(v);
      const expected = !excludedAirports.has(u) && !excludedAirports.has(v) &&
        haversineKm(from.lon, from.lat, to.lon, to.lat) <= 13500;
      eligible += Number(expected);
      for (const [a, b] of [[from, to], [to, from]]) {
        const routes = routeAir(a, b, { avoidSet });
        assert.equal(routes.some((route) => route.signature === `air:${a.id}:DIRECT:${b.id}`),
          expected, `${a.id} -> ${b.id}, avoid=${ids.join(',')}`);
        assert.ok(routes.every((route) => route.chokepoints.every(({ id }) => !avoidSet.has(id))),
          `${a.id} -> ${b.id} exposes an avoided airspace`);
      }
    }
    t.diagnostic(`${ids.join('+') || 'baseline'}: ${eligible} eligible of ${graph.airnet.edges.length} edges, 0 missing`);
  }
});

test('Drayage legs are excluded from transferCount', () => {
  const seaRes = router.findRoutes({ from: 'EGCAI', to: 'NLAMS', modes: ['sea'], maxRoutes: 4 });
  assert.ok(seaRes.routes.length >= 1);
  const route = seaRes.routes[0];
  assert.equal(route.legs.filter((l) => l.kind === 'drayage').length, 2);
  assert.equal(route.legs.filter((l) => l.kind !== 'drayage').length, 1);
  assert.equal(route.metrics.transferCount, 0);

  const air1Stop = router.findRoutes({ from: 'HSC', to: 'JFK', modes: ['air'], maxRoutes: 4 }).routes[0];
  assert.ok(air1Stop);
  assert.equal(air1Stop.legs.filter((l) => l.kind !== 'drayage').length, 2);
  assert.equal(air1Stop.metrics.transferCount, 1);
});

test('Sea-air intermodal routing works opt-in via whitelisted hubs and respects avoid/maxRoutes/cache', () => {
  // Default modes do not include sea-air
  const defaultRes = router.findRoutes({ from: 'CNSNZ', to: 'KENBO', maxRoutes: 8 });
  assert.equal(defaultRes.countsByMode['sea-air'], 0);
  assert.ok(!defaultRes.routes.some((r) => r.mode === 'sea-air'));

  // Opt-in sea-air on CNSNZ -> KENBO
  const res = router.findRoutes({
    from: 'CNSNZ',
    to: 'KENBO',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 9,
    includeGeometry: true,
  });
  const seaRoutes = res.routes.filter((r) => r.mode === 'sea');
  const airRoutes = res.routes.filter((r) => r.mode === 'air');
  const seaAirRoutes = res.routes.filter((r) => r.mode === 'sea-air');
  assert.ok(seaRoutes.length >= 1 && airRoutes.length >= 1 && seaAirRoutes.length >= 1);

  const dxbSeaAir = seaAirRoutes.find((r) => r.viaHub?.id === 'DXB');
  assert.ok(dxbSeaAir, 'expected sea-air via Dubai (AEJEA/DXB)');
  assert.ok(
    dxbSeaAir.metrics.transitDays > airRoutes[0].metrics.transitDays &&
      dxbSeaAir.metrics.transitDays < seaRoutes[0].metrics.transitDays,
    `expected sea-air transitDays (${dxbSeaAir.metrics.transitDays}) between air (${airRoutes[0].metrics.transitDays}) and sea (${seaRoutes[0].metrics.transitDays})`
  );
  assert.ok(
    dxbSeaAir.metrics.costIndex > seaRoutes[0].metrics.costIndex &&
      dxbSeaAir.metrics.costIndex < airRoutes[0].metrics.costIndex,
    `expected sea-air costIndex (${dxbSeaAir.metrics.costIndex}) between sea (${seaRoutes[0].metrics.costIndex}) and air (${airRoutes[0].metrics.costIndex})`
  );
  assert.ok(dxbSeaAir.legs.every((l) => Array.isArray(l.geometry) && l.geometry.length >= 2));

  // Avoid excludes Dubai hub
  const avoidDxb = router.findRoutes({
    from: 'CNSNZ',
    to: 'KENBO',
    modes: ['sea-air'],
    avoid: ['DXB'],
    maxRoutes: 6,
  });
  assert.ok(!avoidDxb.routes.some((r) => r.viaHub?.id === 'DXB'));

  // Cache keys stay distinct when modes includes sea-air
  const tempDir = mkdtempSync(join(tmpdir(), 'mmr-sea-air-'));
  try {
    const cache = createRouteCache({ dbPath: join(tempDir, 'c.sqlite'), graphVersion: graph.graphVersion });
    const k1 = cache.makeKey('routes', { from: 'CNSNZ', to: 'KENBO', modes: ['sea', 'air'] });
    const k2 = cache.makeKey('routes', { from: 'CNSNZ', to: 'KENBO', modes: ['sea', 'air', 'sea-air'] });
    assert.notEqual(k1, k2);
    cache.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function assertBracketAndDetour(res) {
  const bestAir = res.routes.find((r) => r.mode === 'air');
  const bestSea = res.routes.find((r) => r.mode === 'sea');
  const seaAir = res.routes.filter((r) => r.mode === 'sea-air');
  assert.ok(seaAir.length >= 1, `expected >= 1 sea-air route for ${res.origin.id}->${res.destination.id}`);

  for (const r of seaAir) {
    if (bestAir) {
      assert.ok(
        r.metrics.transitDays > bestAir.metrics.transitDays &&
          r.metrics.costIndex < bestAir.metrics.costIndex,
        `${r.viaHub?.id} should be slower & cheaper than best air (${bestAir.metrics.transitDays}d / ${bestAir.metrics.costIndex}), got ${r.metrics.transitDays}d / ${r.metrics.costIndex}`
      );
    }
    if (bestSea) {
      assert.ok(
        r.metrics.transitDays < bestSea.metrics.transitDays &&
          r.metrics.costIndex > bestSea.metrics.costIndex,
        `${r.viaHub?.id} should be faster & pricier than best sea (${bestSea.metrics.transitDays}d / ${bestSea.metrics.costIndex}), got ${r.metrics.transitDays}d / ${r.metrics.costIndex}`
      );
    }
    const tIdx = r.legs.findIndex((l) => l.corridor === '海空联运港机换装');
    assert.ok(tIdx > 0, 'expected port-airport transfer leg');
    const seaTrunkKm = r.legs
      .filter((l) => l.mode === 'sea')
      .reduce((s, l) => s + l.distanceKm, 0);
    assert.ok(seaTrunkKm >= SEA_AIR_MIN_SEA_KM, `seaTrunkKm ${seaTrunkKm} < ${SEA_AIR_MIN_SEA_KM}`);
    assert.ok(
      seaTrunkKm / r.metrics.distanceKm >= SEA_AIR_MIN_SEA_SHARE,
      `seaShare ${(seaTrunkKm / r.metrics.distanceKm).toFixed(3)} < ${SEA_AIR_MIN_SEA_SHARE}`
    );
    const actualSeaAirKm =
      r.legs.slice(0, tIdx).reduce((s, l) => s + l.distanceKm, 0) +
      r.legs.slice(tIdx + 1).reduce((s, l) => s + l.distanceKm, 0);
    assert.ok(
      actualSeaAirKm / res.straightLineKm <= SEA_AIR_MAX_ACTUAL_DETOUR_RATIO,
      `actual detour ${(actualSeaAirKm / res.straightLineKm).toFixed(3)} > ${SEA_AIR_MAX_ACTUAL_DETOUR_RATIO}`
    );
  }

  // Pareto frontier check: primary routes are non-dominated; alternative routes are dominated by >=1 primary
  for (let i = 0; i < seaAir.length; i++) {
    const a = seaAir[i].metrics;
    const dominated = seaAir.some((other, j) => {
      if (i === j) return false;
      const b = other.metrics;
      return (
        b.transitDays <= a.transitDays &&
        b.costIndex <= a.costIndex &&
        (b.transitDays < a.transitDays || b.costIndex < a.costIndex)
      );
    });
    assert.equal(seaAir[i].likelihood, dominated ? 'alternative' : 'primary');
  }

  return { bestAir, bestSea, seaAir };
}

test('Sea-air acceptance: INBOM->NLAMS, CNSZX->Nairobi, CNSHA->ORD, CNSNZ->USNYC, detour boundaries & legOptions reuse', () => {
  // 1. INBOM -> NLAMS: >= 1 via DXB or DOH, bracketed by pure air & pure sea
  const bomAms = router.findRoutes({
    from: 'INBOM',
    to: 'NLAMS',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: bomAmsSa } = assertBracketAndDetour(bomAms);
  assert.ok(
    bomAmsSa.some((r) => r.viaHub?.id === 'DXB' || r.viaHub?.id === 'DOH'),
    'INBOM->NLAMS should include DXB or DOH sea-air route'
  );

  // 2. CNSZX -> 内罗毕: all bracketed, DXB retained, no short-sea PVG, extreme detour IST (~2.096) excluded
  const szxNbo = router.findRoutes({
    from: 'CNSZX',
    to: '内罗毕',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: szxNboSa } = assertBracketAndDetour(szxNbo);
  assert.ok(szxNboSa.some((r) => r.viaHub?.id === 'DXB'), 'CNSZX->内罗毕 should retain DXB');
  assert.ok(!szxNboSa.some((r) => r.viaHub?.id === 'PVG'), 'CNSZX->内罗毕 must not return short-sea PVG');
  assert.ok(!szxNboSa.some((r) => r.viaHub?.id === 'IST'), 'CNSZX->内罗毕 must exclude extreme detour IST (~2.096)');

  // 3. CNSHA -> ORD & CNSNZ -> USNYC: all returned routes satisfy bracket & <= 2.0 detour; extreme detours (> 2.0) filtered
  const shaOrd = router.findRoutes({
    from: 'CNSHA',
    to: 'ORD',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: shaOrdSa } = assertBracketAndDetour(shaOrd);
  assert.ok(shaOrdSa.some((r) => r.viaHub?.id === 'LAX'), 'CNSHA->ORD should retain LAX');
  for (const blockedHub of ['DXB', 'DOH', 'IST', 'AMS']) {
    assert.ok(!shaOrdSa.some((r) => r.viaHub?.id === blockedHub), `CNSHA->ORD should filter detour ${blockedHub}`);
  }

  const szxNyc = router.findRoutes({
    from: 'CNSNZ',
    to: 'USNYC',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  assertBracketAndDetour(szxNyc);

  // 4. Detour boundary: CNSHA->DEHAM via DXB (~1.82) retained under 2.0 guard; CNSNZ->NLAMS & CNSHA->NLAMS via DXB retained
  const shaHam = router.findRoutes({
    from: 'CNSHA',
    to: 'DEHAM',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: shaHamSa } = assertBracketAndDetour(shaHam);
  assert.ok(
    shaHamSa.some((r) => r.viaHub?.id === 'DXB'),
    'CNSHA->DEHAM via DXB (~1.82 actual detour) should be retained under 2.0 guard'
  );

  const szxAms = router.findRoutes({
    from: 'CNSNZ',
    to: 'NLAMS',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: szxAmsSa } = assertBracketAndDetour(szxAms);
  assert.ok(szxAmsSa.some((r) => r.viaHub?.id === 'DXB'), 'CNSNZ->NLAMS via DXB should be retained');

  const shaAms = router.findRoutes({
    from: 'CNSHA',
    to: 'NLAMS',
    modes: ['sea', 'air', 'sea-air'],
    maxRoutes: 24,
  });
  const { seaAir: shaAmsSa } = assertBracketAndDetour(shaAms);
  assert.ok(
    shaAmsSa.some((r) => r.viaHub?.id === 'DXB'),
    'CNSHA->NLAMS via DXB (~1.777 actual detour) should be retained under 2.0 guard'
  );

  // 5. Sub-route legOptions reuse & overlap deduction check on CNSZX -> 内罗毕 via DXB
  const landConnectionsByNode = new Map();
  for (const edge of graph.landEdges ?? []) {
    if (!landConnectionsByNode.has(edge.from)) landConnectionsByNode.set(edge.from, []);
    landConnectionsByNode.get(edge.from).push(edge);
    if (edge.bidirectional) {
      if (!landConnectionsByNode.has(edge.to)) landConnectionsByNode.set(edge.to, []);
      landConnectionsByNode.get(edge.to).push({ ...edge, from: edge.to, to: edge.from });
    }
  }
  const routeSea = createSeaRouter(graph, landConnectionsByNode, graph.portGroups ?? {});
  const routeAir = createAirRouter(graph);

  const originNode = router.resolveNode('CNSZX');
  const portNode = router.resolveNode('AEJEA');
  const airportNode = router.resolveNode('DXB');
  const destNode = router.resolveNode('内罗毕');

  const seaSub = routeSea(originNode, portNode)[0];
  const airSub = routeAir(airportNode, destNode)[0];
  assert.ok(Array.isArray(seaSub.legOptions) && seaSub.legOptions.length === seaSub.legs.length);
  assert.ok(Array.isArray(airSub.legOptions) && airSub.legOptions.length === airSub.legs.length);
  assert.equal(Object.prototype.propertyIsEnumerable.call(seaSub, 'legOptions'), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(airSub, 'legOptions'), false);

  const dxbRoute = szxNboSa.find((r) => r.viaHub?.id === 'DXB');
  const transferLeg = dxbRoute.legs.find((l) => l.corridor === '海空联运港机换装');
  const transferMetrics = estimateLegMetrics(transferLeg, { isSeaAirTransfer: true });

  const sumDays = seaSub.metrics.transitDays + transferMetrics.transitDays + airSub.metrics.transitDays;
  const sumCost = seaSub.metrics.costIndex + transferMetrics.costIndex + airSub.metrics.costIndex;

  const overlapDays = +MODE_PROFILES.air.fixedDwellDays.toFixed(2);
  const overlapCost = +MODE_PROFILES.air.baseCost.toFixed(2);

  // Sea-air must not be lower than independent (sea + transfer + air) minus the air fixed->transfer overlap
  assert.ok(
    dxbRoute.metrics.transitDays >= +(sumDays - overlapDays - 0.1).toFixed(2),
    `transitDays ${dxbRoute.metrics.transitDays} < sumDays (${sumDays}) - overlap (${overlapDays})`
  );
  assert.ok(
    dxbRoute.metrics.costIndex >= +(sumCost - overlapCost - 0.02).toFixed(2),
    `costIndex ${dxbRoute.metrics.costIndex} < sumCost (${sumCost}) - overlap (${overlapCost})`
  );
  // Also verify the observed difference matches the overlap (within rounding)
  assert.ok(
    Math.abs((sumDays - dxbRoute.metrics.transitDays) - overlapDays) <= 0.15,
    `expected day overlap ~${overlapDays}, got ${(sumDays - dxbRoute.metrics.transitDays).toFixed(2)}`
  );
  assert.ok(
    Math.abs((sumCost - dxbRoute.metrics.costIndex) - overlapCost) <= 0.05,
    `expected cost overlap ~${overlapCost}, got ${(sumCost - dxbRoute.metrics.costIndex).toFixed(2)}`
  );
});

test('findRoutes throws an explicit error when modes contains unknown values', () => {
  assert.throws(
    () => router.findRoutes({ from: 'CNSNZ', to: 'NLAMS', modes: ['sea', 'hyperloop'] }),
    /Unknown mode\(s\): hyperloop/
  );
});

test('Reference contract metadata and Ukraine fallback box are preserved', () => {
  assert.ok(graph.refVersion);
  const ukraine = graph.chokepoints?.defaultClosedAirspaces?.find((a) => a.id === 'AS_UKRAINE');
  assert.ok(ukraine?.boxes?.length >= 1);

  const hkgNode = graph.nodes.find((n) => n.id === 'HKHKG');
  assert.ok(hkgNode?.refIds?.includes('city:HKHKG'));
  assert.ok(hkgNode?.refIds?.includes('port:HKHKG'));
});

test('Port code aliases, UNECE names, and source corrections resolve cleanly', () => {
  const cases = [
    ['AEFUJ', 'AEFJR'],
    ['Al Fujayrah', 'AEFJR'],
    ['As Suways', 'EGSUZ'],
    ['Sokhna Port', 'EGSOK'],
    ['CNTXG', 'CNXIP'],
    ['CNXGG', 'CNXIP'],
    ['KRBUS', 'KRPUS'],
    ['VNHCM', 'VNSGN'],
    ['MYPKL', 'MYPKG'],
    ['TWKAO', 'TWKHH'],
    ['CNQDG', 'CNTAO'],
    ['CNNBO', 'CNNGB'],
    ['JOAQB', 'JOAQJ'],
    ['AESHJ', 'AEMKH'],
    ['OMMNQ', 'OMSTQ'],
    ['EGRAB', 'EGRAB'],
  ];

  for (const [query, expectedId] of cases) {
    const results = router.searchNodes({ q: query, limit: 3 });
    assert.equal(
      results[0]?.id,
      expectedId,
      `searchNodes(${JSON.stringify(query)}) expected top hit ${expectedId}, got ${JSON.stringify(results.map((r) => r.id))}`,
    );
  }

  assert.equal(router.resolveNode('AEFUJ')?.id, 'AEFJR');
  assert.equal(router.resolveNode('EGSUE')?.id, 'EGSUZ');
  assert.equal(router.resolveNode('CNTXG')?.id, 'CNXIP');
  assert.equal(router.resolveNode('EGRAB')?.id, 'EGRAB');
});

test('breakdowns reconcile across modes, sea-air handling and via transfers', () => {
  const params = { 'transfer.dwellDays': 1.1, 'transfer.costIndex': 3, 'mode.sea.speedKmh': 34 };
  const mixed = router.findRoutes({ from: 'CNSNZ', to: 'KENBO', modes: ['sea', 'air', 'sea-air'], params });
  const via = router.compareDisruption({ from: 'CNSZX', to: 'AEDXB', via: 'TRMER', avoid: ['CP_HORMUZ'], params });
  const hub = mixed.routes.find((r) => r.mode === 'sea-air');
  assert.ok(hub.metrics.breakdown.legs.some((leg) => leg.days.some((item) =>
    item.params.includes('transfer.dwellDays') && item.value === 1.1)));
  const route = via.viaRoutes.find((r) => r.mode === 'sea-land');
  assert.equal(route.metrics.breakdown.legs.find((leg) => leg.kind === 'transfer').subtotal.costIndex, 3);
  assert.ok(route.metrics.breakdown.legs.some((leg) => leg.days.some((item) => item.expr.includes('34 km/h'))));
  for (const { metrics } of [...mixed.routes, ...via.baseline, ...via.alternatives, ...via.viaRoutes]) {
    const { legs, roundingDays = 0 } = metrics.breakdown;
    assert.equal(metrics.reliabilityScore, undefined);
    assert.equal(metrics.breakdown.reliability, undefined);
    for (const [items, key] of [['days', 'transitDays'], ['cost', 'costIndex']]) {
      for (const leg of legs) {
        assert.ok(leg.from && leg.to && leg.mode && leg.kind);
        const total = leg[items].reduce((sum, item) => sum + item.value, 0);
        assert.ok(Math.abs(total - leg.subtotal[key]) < 0.005001);
      }
      const total = legs.reduce((sum, leg) => sum + leg.subtotal[key], 0);
      const days = items === 'days';
      assert.ok(Math.abs(total + (days ? roundingDays : 0) - metrics[key]) < (days ? 0.050001 : 0.005001));
    }
  }
});

test('synchronous cost scopes restore nested and default parameters after errors', () => {
  const leg = { mode: 'sea', kind: 'trunk', distanceKm: 840 };
  const days = () => estimateLegMetrics(leg).transitDays;
  const slow = resolveCostParams({ 'mode.sea.speedKmh': 17.5 });
  assert.equal(days(), 4.5);
  withCostParams(slow, () => {
    assert.equal(days(), 5.5);
    assert.throws(() => withCostParams(resolveCostParams(), () => {
      assert.equal(days(), 4.5);
      throw new Error('scope test');
    }), /scope test/);
    assert.equal(days(), 5.5);
  });
  assert.equal(days(), 4.5);
});

test('country exclusions apply to surface access for both sea and air, with or without geometry', () => {
  for (const includeGeometry of [true, false]) {
    const query = { from: 'CNSNZ', to: 'NLAMS', modes: ['sea', 'air'], avoid: ['NL'], includeGeometry };
    const comparison = router.compareDisruption(query);
    assert(comparison.baseline.length > 0);
    assert.equal(comparison.affected.length, comparison.baseline.length);
    assert.deepEqual(comparison.alternatives, []);
    assert.deepEqual(router.findRoutes(query).routes, []);
  }
});

test('naming a connecting airport preserves flight pricing, rounding and transfer count', async () => {
  const { scoreItinerary } = await import('../src/engine/via-router.mjs');
  for (const params of [undefined, { 'mode.air.speedKmh': 730, 'transfer.costIndex': 2.3, 'transfer.dwellDays': 0.93 }]) {
    const query = { from: 'CNSNZ', to: 'AEDXB', modes: ['road', 'air'], params };
    const implicit = router.findRoutes({ ...query, via: ['SZX', 'MCT'], segmentModes: ['road', 'air', 'road'] })
      .routes.find(route => route.nodeSequence.includes('BKK'));
    const explicit = router.findRoutes({ ...query, via: ['SZX', 'BKK', 'MCT'], segmentModes: ['road', 'air', 'air', 'road'] })
      .routes.find(route => route.legs.length === 4);
    assert(implicit && explicit);
    assert.deepEqual(explicit.metrics, implicit.metrics);
    assert.deepEqual(explicit.segments.map(s => s.mode), ['road', 'air', 'air', 'road']);
    assert.deepEqual(scoreItinerary(explicit.legs, id => router.resolveNode(id)?.country, params), explicit.metrics);
  }
});

test('adjacent via stops, including endpoint aliases, cannot create local legs', () => {
  for (const via of [['SZX', 'airport:SZX'], ['CNSZX'], ['city:AEDXB']]) {
    assert.throws(() => router.findRoutes({ from: 'CNSNZ', to: 'AEDXB', via }), { statusCode: 400 });
  }
  assert.equal(router.findRoutes({ from: 'CNSNZ', to: 'CNSNZ' }).routes[0].mode, 'local');
});
