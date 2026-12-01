import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_REF_PACKS,
  DEFAULT_REF_REPO,
  DEFAULT_REF_VERSION,
  SUPPORTED_REF_PACKS,
} from '../src/lib/supply-ref.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const REF_TARGET_DIR = join(ROOT_DIR, 'data', 'supply-network-reference');
const RAW_TARGET_DIR = join(ROOT_DIR, 'data', 'raw');
const SIBLING_DIST = resolve(ROOT_DIR, '..', 'supply-network-reference', 'dist');
const SIBLING_RAW = resolve(ROOT_DIR, '..', 'supply-network-reference', 'raw');
const MANIFEST_NAME = 'manifest.json';
const UNPUBLISHED_BUILD_RAW_NAMES = new Set([
  'marnet_searoute.geojson',
  'ports.geojson',
  'airline_routes.json',
]);

function parsePacks() {
  const idx = process.argv.indexOf('--packs');
  const input = (idx !== -1 && process.argv[idx + 1]) || process.env.SUPPLY_REF_PACKS;
  return input ? input.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_REF_PACKS;
}

function parseVersion() {
  if (process.argv.includes('--latest')) return 'latest';
  const idx = process.argv.indexOf('--version');
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  const eq = process.argv.find((arg) => arg.startsWith('--version='));
  if (eq) return eq.slice('--version='.length);
  return DEFAULT_REF_VERSION;
}

export async function resolveLatestReleaseVersion(repo = DEFAULT_REF_REPO) {
  const latestUrl = `https://github.com/${repo}/releases/latest`;
  try {
    const response = await fetch(latestUrl, {
      headers: { 'user-agent': 'multimodal-router/1.0' },
      redirect: 'follow',
    });
    if (response.ok) {
      const match = response.url.match(/\/releases\/tag\/(v\d+\.\d+\.\d+)(?:[/?#]|$)/);
      if (match) {
        console.log(`[latest] ${repo} -> ${match[1]}`);
        return match[1];
      }
    }
  } catch {
    // Fall back to GitHub API or authenticated GitHub CLI.
  }

  try {
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    const response = await fetch(apiUrl, {
      headers: {
        'user-agent': 'multimodal-router/1.0',
        accept: 'application/vnd.github+json',
      },
    });
    if (response.ok) {
      const data = await response.json();
      const tag = String(data?.tag_name ?? '').trim();
      if (/^v\d+\.\d+\.\d+$/.test(tag)) {
        console.log(`[latest] ${repo} -> ${tag}`);
        return tag;
      }
    }
  } catch {
    // Fall back to authenticated GitHub CLI for private releases.
  }

  try {
    const { stdout } = await execFileAsync('gh', ['release', 'view', '-R', repo, '--json', 'tagName', '-q', '.tagName']);
    const tag = stdout.trim();
    if (/^v\d+\.\d+\.\d+$/.test(tag)) {
      console.log(`[latest] ${repo} -> ${tag}`);
      return tag;
    }
  } catch {
    // Handled below.
  }

  throw new Error(`Failed to resolve latest release version for ${repo}`);
}

function packsForPath(path) {
  if (path === 'LICENSE' || path === 'NOTICE') return ['core', 'topology', 'geo-raw'];
  if (/^(topology|i18n|geo)\//.test(path)) return ['topology'];
  if (/^(raw|sources)\//.test(path)) return ['geo-raw'];
  if (/^catalog-ports\//.test(path)) return ['catalog-ports'];
  if (/^catalog-airports\//.test(path)) return ['catalog-airports'];
  if (path === 'catalog-diff.json' || path === 'catalog-quality.json' || /\.tar\.gz$/.test(path)) return [];
  return ['core'];
}

async function downloadAsset(repo, version, asset, tempDir) {
  const url = `https://github.com/${repo}/releases/download/${version}/${asset}`;
  const assetPath = join(tempDir, asset);

  try {
    console.log(`[fetch] ${asset} <- ${url}`);
    const response = await fetch(url, {
      headers: { 'user-agent': 'multimodal-router/1.0' },
    });
    if (response.ok && response.body) {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(assetPath));
      return assetPath;
    }
  } catch {
    // Fetch private releases using the authenticated GitHub CLI.
  }

  try {
    await execFileAsync('gh', ['release', 'download', version, '-R', repo, '-p', asset, '-D', tempDir, '--clobber']);
    return assetPath;
  } catch {
    return null;
  }
}

async function readManifest(dir, version) {
  const path = join(dir, MANIFEST_NAME);
  if (!(await lstat(path)).isFile()) throw new Error(`${MANIFEST_NAME} must be a regular file`);
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  if (String(manifest.version).replace(/^v/, '') !== version.replace(/^v/, '')) {
    throw new Error(`Reference manifest version mismatch: expected ${version}, found ${manifest.version}`);
  }
  if (!manifest.files?.['topology/transfer-hubs.json']?.sha256) {
    throw new Error('Complete reference SHA-256 coverage requires supply-network-reference v1.2.0+.');
  }
  return manifest;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyFiles(dir, manifest, packs, { allowOtherPacks = false } = {}) {
  const matchesPacks = (path) => packsForPath(path).some((pack) => packs.includes(pack));
  const expected = new Map(Object.entries(manifest.files)
    .filter(([path]) => matchesPacks(path)));
  for (const pack of packs) {
    if (![...expected.keys()].some((path) => packsForPath(path).includes(pack))) {
      throw new Error(`No SHA-256 entries in reference manifest for ${pack}`);
    }
  }
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name).slice(dir.length + 1);
    if (path === MANIFEST_NAME) continue;
    if (allowOtherPacks && !matchesPacks(path)) continue;
    if (!entry.isFile()) throw new Error(`Reference payload must be a regular file: ${path}`);
    const integrity = expected.get(path);
    if (!/^[a-f0-9]{64}$/.test(integrity?.sha256 ?? '')) {
      throw new Error(`Missing or invalid SHA-256 in reference manifest for ${path}`);
    }
    const actual = await sha256File(join(dir, path));
    if (actual !== integrity.sha256) {
      throw new Error(`Reference SHA-256 mismatch for ${path}: expected ${integrity.sha256}, got ${actual}`);
    }
    expected.delete(path);
  }
  if (expected.size) throw new Error(`Reference payload is missing: ${[...expected.keys()].join(', ')}`);
}

export async function syncUnpublishedRawDatasets({
  targetDir = REF_TARGET_DIR,
  rawTargetDir = RAW_TARGET_DIR,
  siblingRawDir = SIBLING_RAW,
  force = false,
} = {}) {
  const sourcesPath = join(targetDir, 'sources', 'upstream-datasets.json');
  const datasets = JSON.parse(await readFile(sourcesPath, 'utf8'));
  if (!Array.isArray(datasets)) {
    throw new Error(`Expected array in ${sourcesPath}`);
  }
  const targets = datasets.filter(
    (entry) => entry?.publishRaw === false && UNPUBLISHED_BUILD_RAW_NAMES.has(entry.name)
  );
  if (!targets.length) return;

  await mkdir(rawTargetDir, { recursive: true });
  const mirrorBase = process.env.UPSTREAM_MIRROR_BASE_URL?.replace(/\/+$/, '');

  for (const entry of targets) {
    const destPath = join(rawTargetDir, entry.name);
    if (!force) {
      const existingHash = await sha256File(destPath).catch(() => null);
      if (existingHash === entry.sha256) {
        console.log(`[skip] raw/${entry.name}`);
        continue;
      }
    }

    const tempPath = join(rawTargetDir, `.tmp-${entry.name}-${process.pid}-${Date.now()}`);
    try {
      const siblingPath = siblingRawDir ? join(siblingRawDir, entry.name) : null;
      const siblingHash = siblingPath ? await sha256File(siblingPath).catch(() => null) : null;
      if (siblingHash === entry.sha256) {
        await copyFile(siblingPath, tempPath);
        await rename(tempPath, destPath);
        console.log(`[copy] raw/${entry.name} <- ${siblingRawDir}`);
        continue;
      }

      const urls = [
        ...(mirrorBase ? [`${mirrorBase}/${entry.name}`] : []),
        ...(Array.isArray(entry.mirrors) ? entry.mirrors : []),
        ...(entry.url ? [entry.url] : []),
      ];

      let lastError = null;
      let synced = false;
      for (const url of urls) {
        try {
          console.log(`[fetch] raw/${entry.name} <- ${url}`);
          const response = await fetch(url, {
            headers: { 'user-agent': 'multimodal-router/1.0' },
          });
          if (!response.ok || !response.body) {
            throw new Error(`HTTP ${response.status}`);
          }
          await pipeline(Readable.fromWeb(response.body), createWriteStream(tempPath));
          const actual = await sha256File(tempPath);
          if (actual !== entry.sha256) {
            throw new Error(`SHA-256 mismatch for raw/${entry.name}: expected ${entry.sha256}, got ${actual}`);
          }
          await rename(tempPath, destPath);
          console.log(`[done] raw/${entry.name} -> ${destPath}`);
          synced = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!synced) {
        throw new Error(`Failed to sync raw/${entry.name}: ${lastError?.message ?? 'no candidate URLs'}`, { cause: lastError });
      }
    } finally {
      await rm(tempPath, { force: true });
    }
  }
}

export async function syncSupplyNetworkRef({
  force = false,
  packs = DEFAULT_REF_PACKS,
  targetDir = REF_TARGET_DIR,
  rawTargetDir = RAW_TARGET_DIR,
  repo = DEFAULT_REF_REPO,
  version = DEFAULT_REF_VERSION,
  siblingDist = SIBLING_DIST,
  siblingRawDir = SIBLING_RAW,
  referenceDir = process.env.SUPPLY_REF_DIR,
} = {}) {
  if (referenceDir) {
    console.log(`[skip] supply-network-reference (using SUPPLY_REF_DIR=${referenceDir})`);
    return;
  }
  if (!packs.length || packs.some((pack) => !SUPPORTED_REF_PACKS.includes(pack)) || new Set(packs).size !== packs.length) {
    throw new Error(`Invalid reference packs: ${packs.join(',')}`);
  }
  if (version === 'latest') {
    version = await resolveLatestReleaseVersion(repo);
  }
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid reference version: ${version}`);

  if (!force) {
    const manifest = await readManifest(targetDir, version).catch(() => null);
    if (manifest) {
      const verified = await verifyFiles(targetDir, manifest, packs, { allowOtherPacks: true }).then(() => true, () => false);
      if (verified) {
        console.log(`[skip] supply-network-reference@${version} (${packs.join(',')})`);
        if (packs.includes('geo-raw') && rawTargetDir) {
          await syncUnpublishedRawDatasets({ targetDir, rawTargetDir, siblingRawDir, force });
        }
        return;
      }
    }
  }

  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const tempDir = await mkdtemp(join(parent, '.snr-fetch-'));
  const staged = join(tempDir, 'payload');
  const previous = join(tempDir, 'previous');
  const assetName = (pack) => pack ? `supply-network-reference-${version}-${pack}.tar.gz` : MANIFEST_NAME;
  const assets = packs.map(assetName);
  if (!packs.includes('core')) assets.push(MANIFEST_NAME);
  let preservePrevious = false;
  try {
    let assetDir = tempDir;
    for (const asset of assets) {
      if (!await downloadAsset(repo, version, asset, tempDir)) {
        assetDir = siblingDist;
        break;
      }
    }
    if (assetDir === siblingDist && !(await Promise.all(assets.map(async (asset) =>
      (await lstat(join(assetDir, asset)).catch(() => null))?.isFile()))).every(Boolean)) {
      throw new Error(`Failed to sync supply-network-reference@${version} (${packs.join(',')}) from ${repo}`);
    }

    await mkdir(staged);
    const unpacked = new Map();
    for (const pack of packs) {
      const packDir = join(tempDir, pack);
      await mkdir(packDir);
      await execFileAsync('tar', ['-xzf', join(assetDir, assetName(pack)), '-C', packDir]);
      unpacked.set(pack, packDir);
    }
    const manifestDir = unpacked.get('core') ?? assetDir;
    const manifest = await readManifest(manifestDir, version);
    await copyFile(join(manifestDir, MANIFEST_NAME), join(staged, MANIFEST_NAME));
    for (const [pack, packDir] of unpacked) {
      await verifyFiles(packDir, manifest, [pack]);
      for (const name of await readdir(packDir)) {
        if (name === MANIFEST_NAME) {
          if (pack !== 'core') throw new Error(`Unexpected ${MANIFEST_NAME} in ${pack}`);
          continue;
        }
        await rename(join(packDir, name), join(staged, name));
      }
    }

    let hadPrevious = true;
    try {
      await rename(targetDir, previous);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      hadPrevious = false;
    }
    try {
      await rename(staged, targetDir);
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(previous, targetDir);
        } catch (restoreError) {
          preservePrevious = true;
          throw new AggregateError([error, restoreError], `Could not restore previous reference directory from ${previous}`);
        }
      }
      throw error;
    }
    console.log(`[done] supply-network-reference@${version} (${packs.join(',')}) -> ${targetDir}`);
    if (packs.includes('geo-raw') && rawTargetDir) {
      await syncUnpublishedRawDatasets({ targetDir, rawTargetDir, siblingRawDir, force });
    }
  } finally {
    if (!preservePrevious) await rm(tempDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await syncSupplyNetworkRef({
      force: process.argv.includes('--force'),
      packs: parsePacks(),
      version: parseVersion(),
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
