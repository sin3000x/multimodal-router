import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createRouter } from '../src/engine/router.mjs';
import { createRouterService } from '../src/server.mjs';
import { resolveGraphDir } from '../src/lib/compiled-data.mjs';

const read = (p) => JSON.parse(readFileSync(p));
const lanes = read(process.argv[2] || '../supply-resilience-studio/data/mock/catalog/lanes.json');
const out = process.argv[3] || 'var/gateway-audit';
mkdirSync(out, { recursive: true });
const graphPath = join(await resolveGraphDir(), 'graph.json');
const graph = read(graphPath);
const gatewayPath = process.env.ROUTER_GATEWAYS_FILE || 'config/gateways.json';
const gateways = read(gatewayPath);
const scenarios = {
  base: [],
  dual: ['CP_HORMUZ', 'CP_BAB'],
  default: ['CP_HORMUZ', 'CP_BAB', 'CP_SUEZ', 'AS_MIDEAST'],
};
const modes = ['sea', 'air', 'rail', 'road', 'sea-air'];
const jobs = [];
const rows = [];
for (const lane of lanes) {
  const paths = Object.values(lane.modes)
    .flatMap((m) => m.paths)
    .filter((p) => p.role !== 'primary');
  if (!paths.length) continue;
  const [from, to] = lane.id.split('-');
  const targets = paths.map((p) => {
    const ids = p.anchors.filter((x) => /^(city|airport|port):/.test(x)).map((x) => x.split(':')[1]);
    const chain = p.id.includes('.rail.')
      ? 'rail-sea'
      : p.id.includes('.sea.')
        ? 'sea'
        : p.anchors.some((x) => x.startsWith('port:'))
          ? 'air-sea'
          : 'air';
    const cp = chain === 'sea' ? ['CP_CAPE', 'CP_GIBRALTAR', 'CP_SUEZ'] : chain === 'air' ? [] : ['CP_SUEZ'];
    return { id: p.id, ids, chain, cp };
  });
  rows.push(...targets);
  jobs.push({ targets, input: { from, to, modes, maxRoutes: 12, includeGeometry: true } });
}
assert.equal(new Set(rows.map((r) => r.id)).size, 87);
const summary = { graph: graph.graphVersion, lanes: jobs.length, paths: rows.length, scenarios: {}, ms: {} };
const tally = (a, k) => {
  a[k] = (a[k] ?? 0) + 1;
};
for (const [name, avoid] of Object.entries(scenarios)) {
  let targets, front;
  const counts = (summary.scenarios[name] = { status: {}, truncated: 0, generated: 0, loops: 0 });
  const priority = ['missing', 'loop', 'duplicate', 'pruned', 'frontier', 'returned'];
  function observe(stage, { chain, path, seq, days, cost }) {
    if (stage === 'frontier') front.push({ chain, path, seq, days, cost });
    for (const t of targets) {
      if (t.chain !== chain || !t.cp.every((x) => seq.includes(x))) continue;
      const extra = path.length - t.ids.length;
      if (extra !== 0 && !(chain === 'rail-sea' && extra === 1)) continue;
      if (!t.ids.every((x, i) => path[i ? i + extra : 0] === x)) continue;
      if (priority.indexOf(stage) > priority.indexOf(t[name].stage))
        t[name] = { stage, path, seq, days, cost, extra };
    }
  }
  const router = createRouter(graph, { gateways, onCandidate: observe });
  summary.pool = router.gatewayInfo;
  for (const job of jobs) {
    targets = job.targets;
    front = [];
    for (const t of targets) t[name] = { stage: 'missing' };
    const { routes, gatewayStats: s } = router.findRoutes({ ...job.input, avoid });
    assert(s);
    counts.truncated += Number(s.truncated);
    counts.generated += s.generated;
    counts.loops += s.loops;
    assert.equal(s.generated, s.loops + s.dominated + s.frontier);
    for (const r of routes) {
      assert(!avoid.some((x) => r.nodeSequence.includes(x)));
      if (!r.gatewayPath) continue;
      assert.equal(r.legs[0].from, job.input.from);
      assert.equal(r.legs.at(-1).to, job.input.to);
      assert(r.legs.every((l, i) => !i || r.legs[i - 1].to === l.from));
      observe('returned', {
        chain: r.gatewayChain,
        path: r.gatewayPath,
        seq: r.nodeSequence,
        days: r.metrics.transitDays,
        cost: r.metrics.costIndex,
      });
    }
    for (const t of targets) {
      const hit = t[name];
      if (hit.stage === 'pruned') {
        hit.better = front.find(
          (x) =>
            x.chain === t.chain &&
            x.days <= hit.days &&
            x.cost <= hit.cost &&
            (x.days < hit.days || x.cost < hit.cost),
        );
        assert(hit.better, t.id);
      }
      tally(counts.status, hit.stage);
    }
  }
}
console.log(summary.scenarios);
const csv = [
  [
    '业务路线',
    '换装节点',
    '无避让',
    '双海峡',
    '默认场景',
    '双海峡额外铁路接驳',
    '双海峡样例节点',
    '样例天数',
    '样例成本指数',
    '更优方案节点',
    '节省天数',
    '节省成本指数',
  ],
  ...rows.map((r) => [
    r.id,
    r.ids.join(' → '),
    r.base.stage,
    r.dual.stage,
    r.default.stage,
    r.dual.extra,
    r.dual.seq?.join(' → '),
    r.dual.days?.toFixed(1),
    r.dual.cost?.toFixed(2),
    r.dual.better?.seq.join(' → '),
    r.dual.better ? (r.dual.days - r.dual.better.days).toFixed(1) : null,
    r.dual.better ? (r.dual.cost - r.dual.better.cost).toFixed(2) : null,
  ]),
];
writeFileSync(
  join(out, 'audit.csv'),
  '\ufeff' + csv.map((line) => line.map((v) => JSON.stringify(String(v ?? ''))).join(',')).join('\r\n'),
);
function record(key, samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const q = (p) => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(2);
  summary.ms[key] = { n: samples.length, first: +samples[0].toFixed(2), p50: q(0.5), p95: q(0.95), max: q(1) };
}
const inputs = jobs.map((j) => ({ ...j.input, avoid: scenarios.dual }));
for (const [label, config] of [
  ['off', undefined],
  ['on', gateways],
]) {
  const cold = [];
  for (const input of inputs) {
    const fresh = createRouter(graph, { gateways: config });
    const t = performance.now();
    fresh.findRoutes(input);
    cold.push(performance.now() - t);
  }
  record(label + 'Cold', cold);
  const router = createRouter(graph, { gateways: config });
  for (let pass = 0; pass < 2; pass++) {
    const times = [];
    for (const input of inputs) {
      const t = performance.now();
      router.findRoutes(input);
      times.push(performance.now() - t);
    }
    record(label + (pass ? 'Repeat' : 'FirstPass'), times);
  }
  const temp = mkdtempSync(join(tmpdir(), 'gateways-'));
  const cfg = join(temp, 'cfg.json');
  writeFileSync(cfg, JSON.stringify(config ?? { enabled: false }));
  const svc = await createRouterService({ graphPath, gatewayPath: cfg, dbPath: join(temp, 'db') });
  try {
    await new Promise((resolve) => svc.server.listen(0, '127.0.0.1', resolve));
    for (let pass = 0; pass < 2; pass++) {
      const times = [];
      for (const input of inputs) {
        const t = performance.now();
        const res = await fetch('http://127.0.0.1:' + svc.server.address().port + '/v1/routes/compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        const data = await res.json();
        times.push(performance.now() - t);
        assert.equal(res.status, 200);
        assert.equal(data.meta.cache.hit, Boolean(pass));
      }
      record(label + (pass ? 'HttpCompareHit' : 'HttpCompareMiss'), times);
    }
  } finally {
    await svc.close();
    rmSync(temp, { force: true, recursive: true });
  }
}
console.table(summary.ms);
writeFileSync(join(out, 'audit.json'), JSON.stringify({ summary, gateways, scenarios, rows }, null, 2));
