import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_RAW_DATASET_NAMES, syncRawDatasets } from '../scripts/fetch-datasets.mjs';
import { loadSupplyRef } from '../src/lib/supply-ref.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const portsPayload = 'fixture ports.geojson\n';
const portsSha = createHash('sha256').update(portsPayload).digest('hex');
const zipPayload = 'fixture non-build zip\n';
const zipSha = createHash('sha256').update(zipPayload).digest('hex');

async function makeFixture(t, { remotePayload = portsPayload } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'mmr-fetch-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const refDir = join(scratch, 'reference');
  const rawTargetDir = join(scratch, 'raw');
  await mkdir(join(refDir, 'sources'), { recursive: true });
  await writeFile(
    join(refDir, 'sources', 'upstream-datasets.json'),
    JSON.stringify([
      {
        name: 'ports.geojson',
        url: 'https://example.com/raw/ports.geojson',
        sha256: portsSha,
      },
      {
        name: 'unlocode-2025-1.zip',
        url: 'https://example.com/raw/unlocode-2025-1.zip',
        sha256: zipSha,
      },
    ])
  );

  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    if (String(url).endsWith('/ports.geojson')) {
      return new Response(remotePayload);
    }
    throw new Error(`unexpected download ${url}`);
  });

  return { refDir, rawTargetDir, requested };
}

test('syncRawDatasets downloads verified build raw files and skips non-build entries', async (t) => {
  const { refDir, rawTargetDir, requested } = await makeFixture(t);
  await syncRawDatasets({ refDir, rawTargetDir });

  assert.deepEqual(requested, ['https://example.com/raw/ports.geojson']);
  assert.equal(await readFile(join(rawTargetDir, 'ports.geojson'), 'utf8'), portsPayload);
  await assert.rejects(readFile(join(rawTargetDir, 'unlocode-2025-1.zip')), { code: 'ENOENT' });
  assert.equal(BUILD_RAW_DATASET_NAMES.has('unlocode-2025-1.zip'), false);
});

test('syncRawDatasets skips matching files unless force is true', async (t) => {
  const { refDir, rawTargetDir, requested } = await makeFixture(t);
  await mkdir(rawTargetDir, { recursive: true });
  await writeFile(join(rawTargetDir, 'ports.geojson'), portsPayload);

  await syncRawDatasets({ refDir, rawTargetDir });
  assert.deepEqual(requested, []);

  await syncRawDatasets({ refDir, rawTargetDir, force: true });
  assert.deepEqual(requested, ['https://example.com/raw/ports.geojson']);
});

test('syncRawDatasets rejects SHA-256 mismatch and preserves previous file', async (t) => {
  const { refDir, rawTargetDir } = await makeFixture(t, { remotePayload: 'corrupted payload\n' });
  await mkdir(rawTargetDir, { recursive: true });
  await writeFile(join(rawTargetDir, 'ports.geojson'), 'previous payload\n');

  await assert.rejects(
    syncRawDatasets({ refDir, rawTargetDir }),
    /SHA-256 mismatch for raw\/ports\.geojson/
  );
  assert.equal(await readFile(join(rawTargetDir, 'ports.geojson'), 'utf8'), 'previous payload\n');
});

test('loadSupplyRef loads bundled data/reference by default', async () => {
  const ref = await loadSupplyRef(ROOT_DIR);
  assert.ok(ref.dir.endsWith(join('data', 'reference')));
  assert.ok(ref.anchors.length > 0);
  assert.ok(ref.transferHubs?.ports?.length > 0);
  assert.ok(ref.upstreamDatasets.length > 0);
});

test('loadSupplyRef works with custom SUPPLY_REF_DIR without upstream-datasets.json', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'mmr-ref-light-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, 'topology'), { recursive: true });
  await mkdir(join(scratch, 'i18n'), { recursive: true });
  await mkdir(join(scratch, 'geo'), { recursive: true });
  await Promise.all([
    writeFile(join(scratch, 'anchors.json'), '[]'),
    writeFile(join(scratch, 'manifest.json'), JSON.stringify({ version: '1.5.2', files: {} })),
    writeFile(join(scratch, 'topology', 'transfer-hubs.json'), '{}'),
    writeFile(join(scratch, 'topology', 'air-freighter-links.json'), '[]'),
  ]);

  const prevRefDir = process.env.SUPPLY_REF_DIR;
  process.env.SUPPLY_REF_DIR = scratch;
  try {
    const ref = await loadSupplyRef(scratch);
    assert.deepEqual(ref.upstreamDatasets, []);
    assert.deepEqual(ref.airFreighterLinks, []);
  } finally {
    if (prevRefDir === undefined) delete process.env.SUPPLY_REF_DIR;
    else process.env.SUPPLY_REF_DIR = prevRefDir;
  }
});
