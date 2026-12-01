import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { syncSupplyNetworkRef } from '../scripts/fetch-datasets.mjs';

const version = 'v1.2.0';
const packFiles = {
  core: ['anchors.json', 'schema/transfer-hubs.schema.json'],
  topology: ['topology/transfer-hubs.json', 'geo/countries.geojson'],
  'geo-raw': ['raw/ports.geojson', 'sources/upstream-datasets.json'],
};
const contents = (path) => `fixture data for ${path}\n`;
const manifest = JSON.stringify({
  version: '1.2.0',
  files: Object.fromEntries(Object.values(packFiles).flat().map((path) => [
    path, { sha256: createHash('sha256').update(contents(path)).digest('hex') },
  ])),
});

async function mockRelease(t, { tampered, missing, extra } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'mmr-fetch-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const assets = new Map([['manifest.json', manifest]]);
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
  await mkdir(targetDir);
  await writeFile(join(targetDir, 'anchors.json'), 'previous install');
  return { targetDir, force: true, referenceDir: null, version };
}

test('fetch installs three verified packs and supports a standalone topology manifest', async (t) => {
  const options = await mockRelease(t);
  await syncSupplyNetworkRef(options);
  for (const path of Object.values(packFiles).flat()) {
    assert.equal(await readFile(join(options.targetDir, path), 'utf8'), contents(path));
  }
  assert.equal(await readFile(join(options.targetDir, 'manifest.json'), 'utf8'), manifest);

  await syncSupplyNetworkRef({ ...options, packs: ['topology'] });
  assert.equal(await readFile(join(options.targetDir, 'topology/transfer-hubs.json'), 'utf8'), contents('topology/transfer-hubs.json'));
  await assert.rejects(readFile(join(options.targetDir, 'anchors.json')), { code: 'ENOENT' });
});

test('fetch stops on corrupt, missing or unlisted payloads and preserves the installed data', async (t) => {
  const cases = [
    [{ tampered: 'topology/transfer-hubs.json' }, /SHA-256 mismatch for topology\/transfer-hubs\.json/],
    [{ tampered: 'raw/ports.geojson' }, /SHA-256 mismatch for raw\/ports\.geojson/],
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
