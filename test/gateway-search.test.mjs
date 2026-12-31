import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/engine/router.mjs';
import { createRouteCache } from '../src/cache/route-cache.mjs';
import graph from '../data/compiled/graph.json' with { type: 'json' };
import gateways from './fixtures/gateways.json' with { type: 'json' };

const query = { from: 'CNSNZ', to: 'AEDXB', maxRoutes: 12, avoid: ['CP_HORMUZ', 'CP_BAB'] };
const router = createRouter(graph, { gateways });
test('gateway chains respect continuity, avoidance, accounting and model overrides', () => {
  const a = router.findRoutes(query);
  const b = router.findRoutes(query);
  assert.equal(b.gatewayStats.segments, 0);
  assert(b.gatewayStats.cacheHits > 0);
  assert.deepEqual(a.routes, b.routes);
  assert(!a.gatewayStats.truncated);
  assert(a.routes.some((r) => r.gatewayChain === 'air-sea'));
  assert(a.routes.some((r) => r.gatewayChain === 'rail-sea'));
  for (const r of a.routes) {
    assert(!r.nodeSequence.some((id) => query.avoid.includes(id)));
    assert(r.legs.every((l, i) => !i || l.from === r.legs[i - 1].to));
    const m = r.metrics;
    const sum = (k) => m.breakdown.legs.reduce((s, l) => s + l.subtotal[k], 0);
    assert(Math.abs(sum('costIndex') - m.costIndex) < 0.06);
    assert(Math.abs(sum('transitDays') + (m.breakdown.roundingDays ?? 0) - m.transitDays) < 0.06);
  }
  const c = router.compareDisruption({ ...query, params: { 'transfer.dwellDays': 1.1 } });
  assert(c.gatewayStats.disrupted.segments > 0);
  assert(c.alternatives.some((r) => r.transfers?.some((t) => t.dwellDays === 1.1)));
  const geom = router.findRoutes({ ...query, includeGeometry: true });
  assert(geom.routes.some((r) => r.legs[0].geometry?.length > 1));
  assert(!a.routes.some((r) => r.legs[0].geometry));
});
test('limited lists, explicit via, non-scoped cities, and isolated cache keys', () => {
  const narrowed = { ...gateways, ports: [], airports: ['HKG', 'DXB'] };
  const rr = createRouter(graph, { gateways: narrowed });
  const { routes } = rr.findRoutes({ ...query, modes: ['sea', 'air', 'sea-air', 'road'] });
  assert(routes.length);
  assert(
    routes.every((r) => r.gatewayChain === 'air' && r.originGateway.id === 'HKG' && r.destGateway.id === 'DXB'),
  );
  assert.equal(rr.findRoutes({ ...query, modes: ['sea'] }).routes.length, 0);
  assert.equal(rr.findRoutes({ ...query, modes: ['air'], avoid: ['airport:DXB'] }).routes.length, 0);
  assert.equal(rr.findRoutes({ ...query, to: 'NLAMS' }).gatewayStats, undefined);
  assert.equal(rr.findRoutes({ ...query, via: ['MCT'] }).gatewayStats, undefined);
  assert.equal(rr.resolveNode('port:AEKLF').id, 'AEKLF');
  function key(config) {
    const cache = createRouteCache({ dbPath: ':memory:', graphVersion: graph.graphVersion, gateways: config });
    try {
      return cache.makeKey('routes', query);
    } finally {
      cache.close();
    }
  }
  assert.notEqual(key(gateways), key(narrowed));
  assert.notEqual(key(gateways), key({ ...gateways, independentPassages: false }));
});
test('passage coupling, loop rejection, masks and budget reporting', () => {
  for (const independentPassages of [true, false]) {
    const seen = new Set();
    const rr = createRouter(graph, {
      gateways: { ...gateways, independentPassages },
      onCandidate: (stage, x) => {
        if (x.path.includes('JOAQJ') && x.seq.includes('CP_SUEZ')) seen.add(stage);
      },
    });
    const r = rr.findRoutes({ ...query, to: 'SARUH', modes: ['sea', 'road'] });
    assert.equal(seen.has('loop'), independentPassages);
    assert(r.routes.every((x) => x.mode === 'sea' || x.mode === 'road'));
  }
  const limited = createRouter(graph, { gateways: { ...gateways, maxCandidates: 1 } });
  assert(limited.findRoutes(query).gatewayStats.truncated);
  assert.throws(() => createRouter(graph, { gateways: { ...gateways, ports: ['SZX'] } }), /Invalid/);
});

test('no business lists selects only major airports and ports, retaining explicit policy precedence', () => {
  const { airports, ports, ...policy } = gateways;
  const majorCount = (type) => graph.nodes.filter((n) => n.isMajor && n.functions?.includes(type)).length;
  const expected = {
    source: 'isMajor',
    airports: majorCount('airport'),
    ports: majorCount('port'),
    independentPassages: true,
  };
  const auto = createRouter(graph, { gateways: policy });
  assert.deepEqual(auto.gatewayInfo, expected);
  assert.deepEqual(
    createRouter(graph, { gateways: { ...policy, airports: [], ports: [] } }).gatewayInfo,
    expected,
  );
  assert.equal(router.gatewayInfo.source, 'list');
  assert.equal(router.gatewayInfo.airports, airports.length);
  assert.equal(router.gatewayInfo.ports, ports.length);
  const ids = new Set(graph.nodes.filter((n) => n.isMajor).map((n) => n.id));
  const result = auto.findRoutes(query);
  assert.equal(result.gatewayStats.pool.source, 'isMajor');
  assert(!result.gatewayStats.truncated);
  for (const mode of ['sea', 'air', 'air-sea', 'rail-sea'])
    assert(
      result.routes.some((r) => r.gatewayChain === mode),
      mode,
    );
  for (const route of result.routes.filter((r) => r.gatewayPath)) {
    for (const leg of route.legs.filter((l) => l.mode === 'sea')) {
      if (route.gatewayChain === 'rail-sea' && leg.to !== route.destGateway.id) continue;
      assert(ids.has(leg.from) && ids.has(leg.to));
    }
  }
});

test('Studio can reprice the returned legs and see both extremes of every gateway chain', async () => {
  const { scoreItinerary } = await import('../src/engine/via-router.mjs');
  const { airports, ports, ...policy } = gateways;
  const front = [];
  const rr = createRouter(graph, { gateways: policy, onCandidate(stage, entry) {
    if (stage === 'frontier') front.push(entry);
  } });
  const params = { 'mode.road.baseCost': 0.8, 'transfer.dwellDays': 1.1 };
  const { routes } = rr.findRoutes({ ...query, params });
  assert(front.length > routes.length);
  for (const [chain, candidates] of Object.entries(Object.groupBy(front, item => item.chain))) {
    const matches = routes.filter(route => route.gatewayChain === chain);
    assert.equal(Math.min(...matches.map(r => r.metrics.costIndex)), Math.min(...candidates.map(x => x.cost)));
    assert.equal(Math.min(...matches.map(r => r.metrics.transitDays)), Math.min(...candidates.map(x => x.days)));
  }
  for (const route of routes) {
    const priced = scoreItinerary(JSON.parse(JSON.stringify(route.legs)), id => rr.resolveNode(id)?.country, params);
    for (const key of ['distanceKm', 'transitDays', 'costIndex', 'transferCount']) {
      assert.equal(priced[key], route.metrics[key], route.signature);
    }
  }
});

test('comparison uses minimum days, carries air detours and identifies country exposure', () => {
  const result = router.compareDisruption({ ...query, avoid: ['AS_MIDEAST'] });
  assert.equal(result.impactSummary.bestAlternativeDays,
    Math.min(...[...result.alternatives, ...result.landSubstitutions].map(r => r.metrics.transitDays)));
  const estimated = result.alternatives.filter(r => r.legs.some(l => l.detourEstimated));
  assert(estimated.length && estimated.every(r => r.detourEstimated && r.detouredAround.includes('AS_MIDEAST')));
  const country = router.compareDisruption({ ...query, modes: ['air'], avoid: ['country:AE'] });
  assert(country.baseline.length > 0);
  assert.deepEqual(country.affected, country.baseline);
  assert.equal(country.alternatives.length, 0);
  assert.equal(country.impactSummary.bestAlternativeDays, null);
  assert(country.baseline.every(r => r.legs.every(l => !l.geometry)));
});
