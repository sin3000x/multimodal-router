import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { syncSupplyNetworkRef } from '../scripts/fetch-datasets.mjs';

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
