// Each worker handles exactly one request. No shared process, SQLite cache or warm-up.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

if (process.argv[2] === '--worker') {
  const { createRouterService } = await import('../src/server.mjs');
  const { resolveGraphDir } = await import('../src/lib/compiled-data.mjs');
  const [from, to] = process.argv[3].split('-');
  const dir = mkdtempSync(join(tmpdir(), 'cold-compare-'));
  const graphDir = await resolveGraphDir();
  const svc = await createRouterService({
    graphPath: join(graphDir, 'graph.json'),
    manifestPath: join(graphDir, 'manifest.json'),
    dbPath: join(dir, 'cache.sqlite'),
  });
  try {
    await new Promise((resolve) => svc.server.listen(0, '127.0.0.1', resolve));
    const start = performance.now();
    const response = await fetch('http://127.0.0.1:' + svc.server.address().port + '/v1/routes/compare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        from,
        to,
        avoid: ['CP_HORMUZ', 'CP_BAB'],
        includeGeometry: true,
        maxRoutes: 12,
        modes: ['sea', 'air', 'rail', 'road', 'sea-air'],
      }),
    });
    const { meta, ...result } = await response.json();
    const ms = +(performance.now() - start).toFixed(2);
    assert.equal(response.status, 200);
    assert.equal(meta.cache.hit, false);
    const { baseline, disrupted } = result.gatewayStats;
    assert(!baseline.truncated && !disrupted.truncated);
    const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    console.log([process.argv[3], ms, baseline.generated, disrupted.generated, digest].join(','));
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  const lanes = JSON.parse(
    readFileSync(process.argv[2] || '../supply-resilience-studio/data/mock/catalog/lanes.json'),
  );
  console.log('lane,ms,baseline,disrupted,responseSHA256');
  for (const lane of lanes) {
    if (!Object.values(lane.modes).some((m) => m.paths.some((p) => p.role !== 'primary'))) continue;
    process.stdout.write(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--worker', lane.id]));
  }
}
