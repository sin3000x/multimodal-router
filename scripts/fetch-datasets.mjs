import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSupplyRefDir } from '../src/lib/supply-ref.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const RAW_TARGET_DIR = join(ROOT_DIR, 'data', 'raw');

export const BUILD_RAW_DATASET_NAMES = new Set([
  'marnet_searoute.geojson',
  'ports.geojson',
  'airports.csv',
  'airline_routes.json',
  'fir_boundaries.geojson',
  'ne_10m_roads.geojson',
]);

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export async function syncRawDatasets({
  refDir = resolveSupplyRefDir(ROOT_DIR),
  rawTargetDir = RAW_TARGET_DIR,
  force = false,
} = {}) {
  const sourcesPath = join(refDir, 'sources', 'upstream-datasets.json');
  const datasets = JSON.parse(await readFile(sourcesPath, 'utf8'));
  if (!Array.isArray(datasets)) {
    throw new Error(`Expected array in ${sourcesPath}`);
  }
  const targets = datasets.filter((entry) => BUILD_RAW_DATASET_NAMES.has(entry?.name));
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

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await syncRawDatasets({
      force: process.argv.includes('--force'),
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
