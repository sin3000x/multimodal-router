import { createWriteStream, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_REF_PACKS, DEFAULT_REF_REPO, DEFAULT_REF_VERSION } from '../src/lib/supply-ref.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const REF_TARGET_DIR = join(ROOT_DIR, 'data', 'supply-network-reference');

function parsePacks() {
  const idx = process.argv.indexOf('--packs');
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1].split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.SUPPLY_REF_PACKS) {
    return process.env.SUPPLY_REF_PACKS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_REF_PACKS;
}

async function downloadPack(repo, version, pack, tempDir) {
  const asset = `supply-network-reference-${version}-${pack}.tar.gz`;
  const url = `https://github.com/${repo}/releases/download/${version}/${asset}`;
  const archivePath = join(tempDir, asset);

  try {
    console.log(`[fetch] ${asset} <- ${url}`);
    const response = await fetch(url, {
      headers: { 'user-agent': 'multimodal-router/1.0' },
    });
    if (response.ok && response.body) {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));
      return archivePath;
    }
  } catch {
    // Fallback below
  }

  try {
    await execFileAsync('gh', ['release', 'download', version, '-R', repo, '-p', asset, '-D', tempDir]);
    if (existsSync(archivePath)) return archivePath;
  } catch {
    // Fallback below
  }

  return null;
}

async function syncSupplyNetworkRef(force, packs) {
  if (process.env.SUPPLY_REF_DIR) {
    console.log(`[skip] supply-network-reference (using SUPPLY_REF_DIR=${process.env.SUPPLY_REF_DIR})`);
    return;
  }

  const version = DEFAULT_REF_VERSION;
  const repo = DEFAULT_REF_REPO;
  const manifestPath = join(REF_TARGET_DIR, 'manifest.json');
  const hasCore = existsSync(join(REF_TARGET_DIR, 'anchors.json'));
  const hasTopology = !packs.includes('topology') || existsSync(join(REF_TARGET_DIR, 'topology', 'land-corridors.json'));
  const hasGeoRaw = !packs.includes('geo-raw') || existsSync(join(REF_TARGET_DIR, 'raw', 'marnet_searoute.geojson'));

  if (!force && hasCore && hasTopology && hasGeoRaw) {
    const manifest = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => null);
    if (!manifest?.version || manifest.version === version || `v${manifest.version}` === version) {
      console.log(`[skip] supply-network-reference@${version} (${packs.join(',')})`);
      return;
    }
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'snr-fetch-'));
  try {
    const archives = [];
    let allDownloaded = true;
    for (const pack of packs) {
      const archivePath = await downloadPack(repo, version, pack, tempDir);
      if (!archivePath) {
        allDownloaded = false;
        break;
      }
      archives.push({ pack, archivePath });
    }

    if (allDownloaded) {
      await rm(REF_TARGET_DIR, { recursive: true, force: true });
      await mkdir(REF_TARGET_DIR, { recursive: true });
      for (const { pack, archivePath } of archives) {
        await execFileAsync('tar', ['-xzf', archivePath, '-C', REF_TARGET_DIR]);
        console.log(`[done] ${pack} -> data/supply-network-reference/`);
      }
      return;
    }

    const siblingRoot = resolve(ROOT_DIR, '..', 'supply-network-reference');
    const siblingDist = join(siblingRoot, 'dist');
    const siblingRaw = join(siblingRoot, 'raw');
    if (existsSync(join(siblingDist, 'anchors.json'))) {
      await rm(REF_TARGET_DIR, { recursive: true, force: true });
      await mkdir(REF_TARGET_DIR, { recursive: true });
      for (const item of ['anchors.json', 'sites.json', 'lanes.json', 'regions.json', 'watchlist.json', 'watchlist.csv', 'port-groups.json', 'manifest.json', 'matching', 'schema']) {
        const src = join(siblingDist, item);
        if (existsSync(src)) await cp(src, join(REF_TARGET_DIR, item), { recursive: true });
      }
      if (packs.includes('topology')) {
        for (const item of ['topology', 'i18n', 'geo']) {
          const src = join(siblingDist, item);
          if (existsSync(src)) await cp(src, join(REF_TARGET_DIR, item), { recursive: true });
        }
      }
      if (packs.includes('geo-raw') && existsSync(join(siblingRaw, 'marnet_searoute.geojson'))) {
        await cp(siblingRaw, join(REF_TARGET_DIR, 'raw'), { recursive: true });
      }
      console.log(`[done] supply-network-reference (${packs.join(',')}) copied from sibling ${siblingRoot}`);
      return;
    }

    throw new Error(`Failed to sync supply-network-reference@${version} (${packs.join(',')}) from ${repo}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const force = process.argv.includes('--force');
  const packs = parsePacks();
  await syncSupplyNetworkRef(force, packs);
  console.log('All supply-network-reference datasets ready in data/supply-network-reference/.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
