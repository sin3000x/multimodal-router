import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouterService } from '../src/server.mjs';

test('HTTP service endpoints, canonical caching across standard & industry aliases, and snapshot compatibility', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mmr-srv-'));
  const dbPath = join(tempDir, 'srv-cache.sqlite');

  const service = await createRouterService({ dbPath });
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const { port } = service.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.ok(health.graphVersion);
    assert.match(health.airnetAsOf, /^\d{4}-\d{2}-\d{2}$/);

    // 2. Node search returns standard UN/LOCODE IDs
    const nodesRes = await fetch(`${baseUrl}/v1/nodes?q=Rotterdam`);
    assert.equal(nodesRes.status, 200);
    const nodesData = await nodesRes.json();
    assert.ok(nodesData.nodes.some((n) => n.id === 'NLRTM' && n.codeStandard === 'UN/LOCODE'));

    const shanghaiRes = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q: '上海', endpoint: '1', limit: '8' })}`);
    const shanghai = (await shanghaiRes.json()).nodes;
    assert.equal(shanghai[0].id, 'CNSGH');
    assert.equal(shanghai[0].refId, 'city:CNSGH');
    assert.ok(shanghai.some((n) => n.id === 'PVG' && n.name_zh === '上海浦东机场'));
    assert.ok(shanghai.some((n) => n.id === 'SHA'));

    const shenzhenPorts = ['CNYTN', 'CNSHK', 'CNCWN', 'CNMWN', 'CNDCB'];
    for (const q of ['深圳', '深圳港', 'Shenzhen']) {
      const res = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q, endpoint: '1', limit: '8' })}`);
      assert.equal(res.status, 200);
      const { nodes } = await res.json();
      assert.equal(nodes[0].id, 'CNSNZ');
      assert.deepEqual(nodes.filter((node) => node.type === 'port').map((node) => node.id).sort(), [...shenzhenPorts].sort());
    }

    const shekouRes = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q: '深圳蛇口', endpoint: '1' })}`);
    assert.deepEqual((await shekouRes.json()).nodes.map((node) => node.id), ['CNSHK']);

    for (const [q, parent, ports] of [
      ['广州', 'CNGGZ', ['CNNSA', 'CNHUA']],
      ['上海', 'CNSGH', ['CNSHA', 'CNYAN']],
      ['宁波舟山港', 'CNNGB', ['CNZOS']],
      ['天津', 'CNTSN', ['CNXIP', 'CNTGU']],
      ['迪拜', 'AEDXB', ['AEJEA', 'AEPRA']],
      ['伦敦', 'GBLON', ['GBLGP', 'GBTIL']],
      ['雅加达', 'IDJKT', ['IDTPP']],
      ['巴淡岛', 'IDBTM', ['IDBUR', 'IDKAB', 'IDPBA', 'IDSKP']],
    ]) {
      const res = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q, endpoint: '1', limit: '8' })}`);
      assert.equal(res.status, 200);
      const { nodes } = await res.json();
      assert.equal(nodes[0].id, parent, q);
      assert.deepEqual(nodes.filter((node) => node.type === 'port' && node.id !== parent).map((node) => node.id).sort(), [...ports].sort(), q);
    }

    const yangshanRes = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q: '上海洋山', endpoint: '1' })}`);
    assert.deepEqual((await yangshanRes.json()).nodes.map(({ id, name_zh }) => [id, name_zh]), [['CNYAN', '洋山港']]);

    const passageRes = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q: '苏伊士运河', endpoint: '1' })}`);
    assert.ok(!(await passageRes.json()).nodes.some(({ id }) => id === 'CP_SUEZ'));

    const egyptRes = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q: '埃及', endpoint: '1', limit: '8' })}`);
    assert.equal(egyptRes.status, 200);
    const egyptNodes = (await egyptRes.json()).nodes;
    assert.ok(egyptNodes.some((n) => n.id === 'EGCAI'));
    assert.ok(egyptNodes.some((n) => n.id === 'CAI'));

    for (const q of ['土耳其', '土耳其梅尔辛', '梅尔辛']) {
      const search = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q, endpoint: '1', limit: '8' })}`);
      assert.equal(search.status, 200);
      assert.ok((await search.json()).nodes.some(({ id, country }) => id === 'TRMER' && country === 'TR'), q);
    }

    const graphNodesRes = await fetch(`${baseUrl}/v1/graph/nodes`);
    assert.equal(graphNodesRes.status, 200);
    const graphNodes = await graphNodesRes.json();
    assert.equal(graphNodes.graphVersion, health.graphVersion);
    assert.ok(graphNodes.nodes.length > 100);
    assert.ok(graphNodes.nodes.some((node) => node.id === 'PVG' && node.type === 'airport' && node.routeCount > 0));
    assert.ok(graphNodes.nodes.some((node) => node.id === 'NLRTM' && node.portTier === 1 && node.hasMarnet === true));
    assert.ok(graphNodes.nodes.some((node) => node.id === 'AS_RUSSIA' && Array.isArray(node.boxes) && node.boxes.length > 0 && Array.isArray(node.firs) && node.firs.length > 0 && Array.isArray(node.polygons) && node.polygons.length > 0));
    assert.ok(graphNodes.nodes.some((node) => node.id === 'CNSNZ' && node.refId === 'city:CNSNZ' && node.landDegree > 0));
    assert.ok(graphNodes.nodes.every((node) => Number.isFinite(node.lon) && Number.isFinite(node.lat)));
    const gatewayTypeById = new Map(graphNodes.nodes.map(({ id, gatewayType }) => [id, gatewayType]));
    for (const [id, gatewayType] of [
      ['NLRTM', 'water'], ['KZAAU', 'water'], ['PVG', 'air'], ['HKG', 'air'],
      ['CNALA', 'land'], ['BORDER_SZ_HK', 'land'],
      ['DAL', undefined], ['DEDUI', undefined], ['CNSNZ', undefined],
    ]) {
      assert.ok(gatewayTypeById.has(id), id);
      assert.equal(gatewayTypeById.get(id), gatewayType, id);
    }
    assert.deepEqual(graphNodes.nodes.filter(({ name_zh }) => !/\p{Script=Han}/u.test(name_zh ?? '')).map(({ id }) => id), []);

    for (const q of ['霍尼亚拉国际机场', 'Honiara International Airport', 'HIR']) {
      const res = await fetch(`${baseUrl}/v1/nodes?${new URLSearchParams({ q, endpoint: '1' })}`);
      const { nodes } = await res.json();
      assert.ok(nodes.some(({ id, name_zh }) => id === 'HIR' && name_zh === '霍尼亚拉国际机场'), q);
    }

    const graphLinksRes = await fetch(`${baseUrl}/v1/graph/links`);
    assert.equal(graphLinksRes.status, 200);
    const graphLinks = await graphLinksRes.json();
    assert.equal(graphLinks.graphVersion, health.graphVersion);
    assert.equal(graphLinks.sea.length, health.counts.marnetEdges);
    assert.equal(graphLinks.land.length, health.counts.landEdges);
    assert.ok(graphLinks.counts && graphLinks.counts.road > 1000 && graphLinks.counts.air > 1000);
    assert.ok(graphLinks.land.every(({ coords }) => coords.length >= 2 && coords.flat().every(Number.isFinite)));

    const roadAirRes = await fetch(`${baseUrl}/v1/graph/links?layers=road,air`);
    assert.equal(roadAirRes.status, 200);
    const roadAirLinks = await roadAirRes.json();
    assert.equal(roadAirLinks.sea, undefined);
    assert.ok(roadAirLinks.road.length > 1000);
    assert.ok(roadAirLinks.air.length > 1000);

    const firRes = await fetch(`${baseUrl}/v1/graph/links?layers=fir`);
    assert.equal(firRes.status, 200);
    const firLinks = await firRes.json();
    assert.ok(Array.isArray(firLinks.fir) && firLinks.fir.length > 300);

    // 3. Chokepoints
    const cpRes = await fetch(`${baseUrl}/v1/chokepoints`);
    assert.equal(cpRes.status, 200);
    const cpData = await cpRes.json();
    assert.ok(cpData.chokepoints.some((c) => c.id === 'CP_SUEZ' && c.refId === 'chokepoint:suez-canal'));

    // 4. POST /v1/routes miss -> alias & refId share exact same cache entry!
    const r1 = await fetch(`${baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'CNSNZ', to: 'NLAMS', maxRoutes: 6 }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.meta.cache.hit, false);
    assert.equal(d1.origin.id, 'CNSNZ');
    assert.equal(d1.origin.refId, 'city:CNSNZ');
    assert.equal(d1.origin.name_zh, '深圳');
    assert.equal(d1.destination.id, 'NLAMS');
    assert.equal(d1.destination.name_zh, '阿姆斯特丹');
    assert.ok(!d1.routes.some((r) => r.mode === 'sea' && r.destGateway.id === 'DEDUI'));
    assert.ok(d1.routes.length >= 3);

    // Querying via Chinese names, industry aliases, or reference IDs (<kind>:<code>) hits same canonical cache entry
    const r2 = await fetch(`${baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'CNSZX', to: '阿姆斯特丹', maxRoutes: 6 }),
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.meta.cache.hit, true);
    assert.equal(d2.meta.cache.layer, 'memory');
    assert.equal(d2.origin.id, 'CNSNZ');
    assert.equal(d2.destination.id, 'NLAMS');

    const r3 = await fetch(`${baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'city:CNSNZ', to: 'city:NLAMS', maxRoutes: 6 }),
    });
    assert.equal(r3.status, 200);
    const d3 = await r3.json();
    assert.equal(d3.meta.cache.hit, true);
    assert.equal(d3.origin.id, 'CNSNZ');
    assert.equal(d3.destination.id, 'NLAMS');

    const airportRes = await fetch(`${baseUrl}/v1/routes?${new URLSearchParams({ from: '浦东机场', to: '阿姆斯特丹', modes: 'air' })}`);
    assert.equal(airportRes.status, 200);
    assert.equal((await airportRes.json()).origin.id, 'PVG');

    const portRes = await fetch(`${baseUrl}/v1/routes?${new URLSearchParams({ from: 'CNSHK', to: 'NLAMS', modes: 'sea' })}`);
    assert.equal(portRes.status, 200);
    const portRoute = await portRes.json();
    assert.equal(portRoute.origin.id, 'CNSHK');
    assert.ok(portRoute.routes.some((route) => route.originGateway.id === 'CNSHK'));

    const seaAirRes = await fetch(`${baseUrl}/v1/routes?${new URLSearchParams({ from: 'CNSNZ', to: 'KENBO', modes: 'sea,air,sea-air', maxRoutes: '9' })}`);
    assert.equal(seaAirRes.status, 200);
    const seaAirData = await seaAirRes.json();
    assert.ok(seaAirData.countsByMode['sea-air'] >= 1);
    assert.ok(seaAirData.routes.some((route) => route.mode === 'sea-air'));

    // Unknown modes return 400 Bad Request on both GET and POST
    const badModeGet = await fetch(`${baseUrl}/v1/routes?${new URLSearchParams({ from: 'CNSNZ', to: 'NLAMS', modes: 'sea,hyperloop' })}`);
    assert.equal(badModeGet.status, 400);
    const badModeGetJson = await badModeGet.json();
    assert.match(badModeGetJson.error, /Unknown mode\(s\): hyperloop/);

    const badModePost = await fetch(`${baseUrl}/v1/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'CNSNZ', to: 'NLAMS', modes: ['air', 'teleport'] }),
    });
    assert.equal(badModePost.status, 400);
    const badModePostJson = await badModePost.json();
    assert.match(badModePostJson.error, /Unknown mode\(s\): teleport/);

    // 5. POST /v1/routes/compare (supports refId in avoid and shares cache with short ID)
    const cmpRes = await fetch(`${baseUrl}/v1/routes/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'CNSNZ', to: 'NLAMS', avoid: ['CP_SUEZ'] }),
    });
    assert.equal(cmpRes.status, 200);
    const cmp = await cmpRes.json();
    assert.equal(cmp.impactSummary.seaDetoured, true);
    assert.ok(cmp.alternatives.some((r) => r.chokepoints.some((c) => c.id === 'CP_CAPE')));

    const cmpRefRes = await fetch(`${baseUrl}/v1/routes/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'city:CNSNZ', to: 'city:NLAMS', avoid: ['chokepoint:suez-canal'] }),
    });
    assert.equal(cmpRefRes.status, 200);
    const cmpRef = await cmpRefRes.json();
    assert.equal(cmpRef.meta.cache.hit, true);
    assert.deepEqual(cmpRef.avoid, ['CP_SUEZ']);

    // 6. POST /v1/precompute (requires explicit pairs)
    const emptyPreRes = await fetch(`${baseUrl}/v1/precompute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(emptyPreRes.status, 400);

    const preRes = await fetch(`${baseUrl}/v1/precompute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairs: [{ from: 'CNSNZ', to: 'GBLON' }],
        avoidScenarios: [[], ['CP_SUEZ']],
      }),
    });
    assert.equal(preRes.status, 200);
    const pre = await preRes.json();
    assert.equal(pre.ok, true);
    assert.equal(pre.warmed, 2);

    // 7. Service index JSON & reference countries.geojson
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const indexData = await indexRes.json();
    assert.equal(indexData.service, 'multimodal-router');
    assert.equal(indexData.graphVersion, service.graphVersion);

    const geoRes = await fetch(`${baseUrl}/countries.geojson`);
    assert.equal(geoRes.status, 200);
    const geo = await geoRes.json();
    assert.equal(geo.type, 'FeatureCollection');
    assert.ok(Array.isArray(geo.features) && geo.features.length > 100);
  } finally {
    await service.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('HTTP via routes validate nodes and cache the canonical ordered itinerary', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mmr-via-srv-'));
  const service = await createRouterService({ dbPath: join(tempDir, 'cache.sqlite') });
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${service.server.address().port}`;
  const input = { from: 'CNSZX', to: 'AEDXB', avoid: 'CP_HORMUZ' };
  const get = (path, params) => fetch(`${baseUrl}${path}?${params}`);
  const post = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  try {
    const standard = await get('/v1/routes', new URLSearchParams(input));
    const standardData = await standard.json();
    assert.equal(standard.status, 200);
    assert.equal(standardData.via, undefined);

    const repeated = new URLSearchParams(input);
    repeated.append('via', 'TRMER');
    repeated.append('via', 'AEKLF');
    const response = await get('/v1/routes', repeated);
    const first = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(first.via, ['TRMER', 'AEKLF']);
    assert.notEqual(first.meta.cache.key, standardData.meta.cache.key);

    const alias = await post('/v1/routes', { ...input, via: ['梅尔辛', 'AEKLF'] });
    const aliasData = await alias.json();
    assert.equal(alias.status, 200);
    assert.equal(aliasData.meta.cache.hit, true);
    assert.equal(aliasData.meta.cache.key, first.meta.cache.key);

    const reversed = await get('/v1/routes', new URLSearchParams({ ...input, via: 'AEKLF,TRMER' }));
    const reversedData = await reversed.json();
    assert.equal(reversed.status, 200);
    assert.deepEqual(reversedData.via, ['AEKLF', 'TRMER']);
    assert.notEqual(reversedData.meta.cache.key, first.meta.cache.key);

    const compare = await get('/v1/routes/compare', new URLSearchParams({ ...input, via: 'TRMER' }));
    const compared = await compare.json();
    assert.equal(compare.status, 200);
    assert.ok(compared.alternatives.some(({ destGateway }) => destGateway.id === 'AEKLF'));
    assert.ok(compared.viaRoutes.some(({ mode }) => mode === 'sea-land'));

    const badResponses = await Promise.all([
      get('/v1/routes', new URLSearchParams({ ...input, via: 'TRMER,UNKNOWN_VIA' })),
      post('/v1/routes', { ...input, via: ['TRMER', 'UNKNOWN_VIA'] }),
    ]);
    for (const bad of badResponses) {
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).error, 'Unknown via node: UNKNOWN_VIA');
    }
  } finally {
    await service.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('HTTP model catalog, temporary overrides, canonical cache keys and validation', async (t) => {
  const service = await createRouterService({ dbPath: ':memory:' });
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.server.address().port}/v1`;
  const catalog = await (await fetch(base + '/model/params')).json();
  const defs = catalog.groups.flatMap((group) => group.params);
  const speed = 'mode.sea.speedKmh';
  const hidden = 'seaSearch.destGatewayRadiusKm';
  assert.equal(catalog.groups.length, 3);
  assert.equal(defs.length, 24);
  assert.equal(defs.find((p) => p.key === speed).default, 35);
  assert.equal(defs.find((p) => p.key === hidden), undefined);

  const input = { from: 'CNSNZ', to: 'NLRTM', modes: 'sea' };
  const post = (params) => fetch(base + '/routes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, params }),
  });
  const normal = await (await post()).json();
  const params = { [speed]: 20, 'mode.sea.baseCost': 2 };
  const slow = await (await post(params)).json();
  assert.ok(slow.routes[0].metrics.transitDays > normal.routes[0].metrics.transitDays);
  assert.equal(slow.meta.modelVersion, catalog.modelVersion);
  assert.deepEqual(slow.meta.overrides, params);
  assert.notEqual(slow.meta.cache.key, normal.meta.cache.key);
  const reordered = await (await post({ 'mode.sea.baseCost': 2, [speed]: 20 })).json();
  assert.equal(reordered.meta.cache.key, slow.meta.cache.key);
  assert.equal(reordered.meta.cache.hit, true);
  const reset = await (await post({ [speed]: 35 })).json();
  assert.deepEqual(reset.meta.overrides, {});
  assert.equal(reset.meta.cache.key, normal.meta.cache.key);
  const query = new URLSearchParams({ ...input, params: JSON.stringify(params) });
  const compare = await (await fetch(base + '/routes/compare?' + query)).json();
  assert.deepEqual(compare.meta.overrides, params);
  assert.equal(compare.meta.modelVersion, catalog.modelVersion);
  assert.deepEqual(compare.baseline[0].metrics, slow.routes[0].metrics);
  for (const invalid of [{ unknown: 1 }, { [hidden]: 100 }, { [speed]: 0 }, { [speed]: 2001 },
    { [speed]: true }, { [speed]: null }, [], 'null', '{']) {
    assert.equal((await post(invalid)).status, 400, JSON.stringify(invalid));
  }
});

test('HTTP segment modes are ordered, checked and cached separately from automatic via routes', async t => {
  const service = await createRouterService({ dbPath: ':memory:' });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const post = async (query, path = 'routes') => {
    const response = await fetch('http://127.0.0.1:' + service.server.address().port + '/v1/' + path, {
      method: 'POST', body: JSON.stringify(query),
    });
    return { status: response.status, ...await response.json() };
  };
  const query = { from: 'CNSNZ', via: ['TRMER'], to: 'AEDXB', modes: ['sea', 'road'] };
  const fixed = { ...query, segmentModes: ['sea', 'road'] };
  const auto = await post(query);
  const constrained = await post(fixed);
  assert.notEqual(auto.meta.cache.key, constrained.meta.cache.key);
  assert(constrained.routes.length);
  assert(constrained.routes.every(r => r.segments.map(s => s.mode).join() === 'sea,road'));
  const comparison = await post(fixed, 'routes/compare');
  assert.deepEqual(comparison.viaRoutes, constrained.routes);
  assert.equal((await post(fixed)).meta.cache.hit, true);
  assert.equal((await post({ ...fixed, via: [] })).status, 400);
  assert.equal((await post({ ...fixed, segmentModes: ['sea'] })).status, 400);
  assert.equal((await post({ ...fixed, segmentModes: ['air', 'road'] })).status, 400);
  assert.equal((await post({ ...fixed, avoid: ['UNKNOWN_STOP'] })).status, 400);
  const a = await post({ from: '114.061,22.541', to: 'AEDXB', modes: ['air'] });
  const b = await post({ from: '114.064,22.544', to: 'AEDXB', modes: ['air'] });
  assert.notEqual(a.meta.cache.key, b.meta.cache.key);
  assert.equal(b.origin.lat, 22.544);
});
