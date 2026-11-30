import { createWriteStream, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_REF_REPO, DEFAULT_REF_VERSION } from '../src/lib/supply-ref.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const RAW_DIR = join(ROOT_DIR, 'data', 'raw');
const REF_TARGET_DIR = join(ROOT_DIR, 'data', 'supply-network-reference');

const DATASETS = [
  {
    name: 'marnet_searoute.geojson',
    url: 'https://raw.githubusercontent.com/genthalili/searoute-py/main/searoute/data/marnet_searoute.geojson',
    description: 'Eurostat/ORNL MARNET maritime routing graph (4,109 edges + 13 passages)',
  },
  {
    name: 'ports.geojson',
    url: 'https://raw.githubusercontent.com/genthalili/searoute-py/main/searoute/data/ports.geojson',
    description: 'Global maritime ports with UN/LOCODE and coordinates',
  },
  {
    name: 'airports.csv',
    url: 'https://davidmegginson.github.io/ourairports-data/airports.csv',
    description: 'OurAirports public-domain global airport catalog',
  },
  {
    name: 'ne_10m_roads.geojson',
    url: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_roads.geojson',
    description: 'Natural Earth 1:10m global highway network',
  },
  {
    name: 'airline_routes.json',
    url: 'https://raw.githubusercontent.com/Jonty/airline-route-data/main/airline_routes.json',
    description: 'Global scheduled airline route network indexed by IATA code',
  },
  {
    name: 'fir_boundaries.geojson',
    url: 'https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/Boundaries.geojson',
    description: 'VATSIM VATSpy global ICAO FIR/UIR airspace boundary polygons (GeoJSON)',
  },
];

async function existsNonEmpty(filePath) {
  try {
    await access(filePath);
    const info = await stat(filePath);
    return info.size > 0;
  } catch {
    return false;
  }
}

async function downloadFile(dataset, force) {
  const target = join(RAW_DIR, dataset.name);
  if (!force && (await existsNonEmpty(target))) {
    const info = await stat(target);
    console.log(`[skip] ${dataset.name} (${(info.size / 1024).toFixed(1)} KB)`);
    return;
  }

  await mkdir(dirname(target), { recursive: true });
  console.log(`[fetch] ${dataset.name} <- ${dataset.url}`);
  const response = await fetch(dataset.url, {
    headers: { 'user-agent': 'multimodal-router/1.0' },
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to fetch ${dataset.url}: HTTP ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
  const info = await stat(target);
  console.log(`[done] ${dataset.name} (${(info.size / 1024).toFixed(1)} KB)`);
}

async function syncSupplyNetworkRef(force) {
  if (process.env.SUPPLY_REF_DIR) {
    console.log(`[skip] supply-network-reference (using SUPPLY_REF_DIR=${process.env.SUPPLY_REF_DIR})`);
    return;
  }

  const version = DEFAULT_REF_VERSION;
  const repo = DEFAULT_REF_REPO;
  const manifestPath = join(REF_TARGET_DIR, 'manifest.json');
  const anchorsPath = join(REF_TARGET_DIR, 'anchors.json');

  if (!force && existsSync(anchorsPath)) {
    const manifest = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => null);
    if (!manifest?.version || manifest.version === version || `v${manifest.version}` === version) {
      console.log(`[skip] supply-network-reference (${version})`);
      return;
    }
  }

  const asset = `supply-network-reference-${version}.tar.gz`;
  const url = `https://github.com/${repo}/releases/download/${version}/${asset}`;
  const tempDir = await mkdtemp(join(tmpdir(), 'snr-fetch-'));

  try {
    const archivePath = join(tempDir, asset);
    let downloaded = false;

    try {
      console.log(`[fetch] ${asset} <- ${url}`);
      const response = await fetch(url, {
        headers: { 'user-agent': 'multimodal-router/1.0' },
      });
      if (response.ok && response.body) {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));
        downloaded = true;
      }
    } catch {
      // Fallback below
    }

    if (!downloaded) {
      try {
        await execFileAsync('gh', ['release', 'download', version, '-R', repo, '-p', asset, '-D', tempDir]);
        downloaded = existsSync(archivePath);
      } catch {
        // Fallback below
      }
    }

    if (downloaded) {
      await rm(REF_TARGET_DIR, { recursive: true, force: true });
      await mkdir(REF_TARGET_DIR, { recursive: true });
      await execFileAsync('tar', ['-xzf', archivePath, '-C', REF_TARGET_DIR]);
      console.log(`[done] supply-network-reference@${version} -> data/supply-network-reference/`);
      return;
    }

    const siblingDist = resolve(ROOT_DIR, '..', 'supply-network-reference', 'dist');
    if (existsSync(join(siblingDist, 'anchors.json'))) {
      await rm(REF_TARGET_DIR, { recursive: true, force: true });
      await cp(siblingDist, REF_TARGET_DIR, { recursive: true });
      console.log(`[done] supply-network-reference (copied from ${siblingDist})`);
      return;
    }

    throw new Error(`Failed to sync supply-network-reference@${version} from ${repo}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const force = process.argv.includes('--force');
  await mkdir(RAW_DIR, { recursive: true });
  for (const dataset of DATASETS) {
    await downloadFile(dataset, force);
  }
  await syncSupplyNetworkRef(force);
  console.log('All public datasets ready in data/raw/ and data/supply-network-reference/.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
