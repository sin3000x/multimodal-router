import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { syncSupplyNetworkRef, resolveLatestReleaseVersion } from '../scripts/fetch-datasets.mjs';
import { loadSupplyRef } from '../src/lib/supply-ref.mjs';

const version = 'v1.3.1';
const unpublishedRawPayload = 'fixture unpublished ports.geojson\n';
const unpublishedRawSha = createHash('sha256').update(unpublishedRawPayload).digest('hex');
const upstreamDatasetsJson = JSON.stringify([
  {
    name: 'ports.geojson',
    url: 'https://example.com/raw/ports.geojson',
    sha256: unpublishedRawSha,
    publishRaw: false,
  },
]);
const packFiles = {
  core: ['anchors.json', 'schema/transfer-hubs.schema.json', 'LICENSE', 'NOTICE'],
  topology: ['topology/transfer-hubs.json', 'geo/countries.geojson', 'LICENSE', 'NOTICE'],
  'geo-raw': ['raw/airports.csv', 'sources/upstream-datasets.json', 'LICENSE', 'NOTICE'],
  'catalog-ports': ['catalog-ports/records.json', 'catalog-ports/manifest.json'],
};
const releaseOnlyFiles = [
  'catalog-diff.json',
  'catalog-quality.json',
  `supply-network-reference-${version}-catalog-ports.tar.gz`,
];
const contents = (path) => (
  path === 'sources/upstream-datasets.json' ? upstreamDatasetsJson : `fixture data for ${path}\n`
);
const manifest = JSON.stringify({
  version: '1.3.1',
  files: Object.fromEntries(
    [...new Set([...Object.values(packFiles).flat(), ...releaseOnlyFiles])].map((path) => [
      path, { sha256: createHash('sha256').update(contents(path)).digest('hex') },
    ])
  ),
});

async function mockRelease(t, { tampered, missing, extra } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'mmr-fetch-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const assets = new Map([
    ['manifest.json', manifest],
    ['ports.geojson', unpublishedRawPayload],
  ]);
  for (const [pack, paths] of Object.entries(packFiles)) {
    const dir = join(scratch, pack);
    await mkdir(dir);
    const included = paths.filter((path) => path !== missing);
    if (pack === 'core') included.push('manifest.json');
    if (pack === 'topology' && extra) included.push(extra);
    for (const path of included) {
      const file = join(dir, path);
      await mkdir(dirname(file), { recursive: true });
      const data = path === 'manifest.json' ? manifest
        : path === tampered ? 'corrupted' : contents(path);
      await writeFile(file, data);
    }
    const asset = `supply-network-reference-${version}-${pack}.tar.gz`;
    execFileSync('tar', ['-czf', join(scratch, asset), '-C', dir, ...included], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    assets.set(asset, await readFile(join(scratch, asset)));
  }
  t.mock.method(globalThis, 'fetch', async (url) => {
    const asset = basename(new URL(url).pathname);
    assert.ok(assets.has(asset), `unexpected download ${asset}`);
    return new Response(assets.get(asset));
  });

  const targetDir = join(scratch, 'installed');
  const rawTargetDir = join(scratch, 'raw-installed');
  await mkdir(targetDir);
  await writeFile(join(targetDir, 'anchors.json'), 'previous install');
  return {
    targetDir,
    rawTargetDir,
    siblingRawDir: null,
    force: true,
    referenceDir: null,
    version,
  };
}

test('fetch installs verified v1.3.1 packs, syncs unpublished raw files, and supports standalone topology', async (t) => {
  const options = await mockRelease(t);
  await syncSupplyNetworkRef({ ...options, packs: ['core', 'topology', 'geo-raw', 'catalog-ports'] });
  for (const path of Object.values(packFiles).flat()) {
    assert.equal(await readFile(join(options.targetDir, path), 'utf8'), contents(path));
  }
  assert.equal(await readFile(join(options.targetDir, 'manifest.json'), 'utf8'), manifest);
  assert.equal(await readFile(join(options.rawTargetDir, 'ports.geojson'), 'utf8'), unpublishedRawPayload);

  await syncSupplyNetworkRef({ ...options, packs: ['topology'] });
  assert.equal(await readFile(join(options.targetDir, 'topology/transfer-hubs.json'), 'utf8'), contents('topology/transfer-hubs.json'));
  await assert.rejects(readFile(join(options.targetDir, 'anchors.json')), { code: 'ENOENT' });
});

test('fetch stops on corrupt, missing or unlisted payloads and preserves the installed data', async (t) => {
  const cases = [
    [{ tampered: 'topology/transfer-hubs.json' }, /SHA-256 mismatch for topology\/transfer-hubs\.json/],
    [{ tampered: 'raw/airports.csv' }, /SHA-256 mismatch for raw\/airports\.csv/],
    [{ missing: 'schema/transfer-hubs.schema.json' }, /payload is missing: schema\/transfer-hubs\.schema\.json/],
    [{ extra: 'i18n/unlisted.json' }, /Missing or invalid SHA-256 in reference manifest for i18n\/unlisted\.json/],
  ];
  for (const [fixture, error] of cases) {
    await t.test(Object.values(fixture)[0], async (subtest) => {
      const options = await mockRelease(subtest, fixture);
      await assert.rejects(syncSupplyNetworkRef(options), error);
      assert.equal(await readFile(join(options.targetDir, 'anchors.json'), 'utf8'), 'previous install');
    });
  }
});

test('loadSupplyRef works with core and topology packs only (without geo-raw upstream-datasets.json)', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'mmr-ref-light-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, 'topology'), { recursive: true });
  await mkdir(join(scratch, 'i18n'), { recursive: true });
  await mkdir(join(scratch, 'geo'), { recursive: true });
  await Promise.all([
    writeFile(join(scratch, 'anchors.json'), '[]'),
    writeFile(join(scratch, 'sites.json'), '[]'),
    writeFile(join(scratch, 'lanes.json'), '[]'),
    writeFile(join(scratch, 'manifest.json'), JSON.stringify({ version: '1.4.0', files: {} })),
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

test('resolveLatestReleaseVersion resolves tag from GitHub redirect and API fallback', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/releases/latest')) {
      const res = new Response('', { status: 200 });
      Object.defineProperty(res, 'url', {
        value: 'https://github.com/sin3000x/supply-network-reference/releases/tag/v1.5.0',
      });
      return res;
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  assert.equal(await resolveLatestReleaseVersion('sin3000x/supply-network-reference'), 'v1.5.0');
});

test('syncSupplyNetworkRef resolves version="latest" before downloading assets', async (t) => {
  const options = await mockRelease(t);
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/releases/latest')) {
      const res = new Response('', { status: 200 });
      Object.defineProperty(res, 'url', {
        value: `https://github.com/sin3000x/supply-network-reference/releases/tag/${version}`,
      });
      return res;
    }
    return origFetch(url, init);
  });

  await syncSupplyNetworkRef({ ...options, version: 'latest', packs: ['core', 'topology'] });
  assert.equal(await readFile(join(options.targetDir, 'anchors.json'), 'utf8'), contents('anchors.json'));
});
