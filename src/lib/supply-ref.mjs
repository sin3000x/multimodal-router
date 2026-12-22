import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Resolve the directory containing local reference snapshot files (`data/reference/`).
 */
export function resolveSupplyRefDir(rootDir) {
  if (process.env.SUPPLY_REF_DIR) {
    return resolve(process.env.SUPPLY_REF_DIR);
  }
  const localDir = join(rootDir, 'data', 'reference');
  if (existsSync(join(localDir, 'anchors.json'))) {
    return localDir;
  }
  throw new Error(
    'Reference data not found in data/reference. Restore data/reference or set SUPPLY_REF_DIR.'
  );
}

/**
 * Resolve path to an individual raw upstream dataset file in `data/raw/`.
 */
export function resolveRawFilePath(rootDir, filename) {
  const candidates = [join(rootDir, 'data', 'raw', filename)];
  if (process.env.SUPPLY_REF_DIR) {
    candidates.unshift(join(resolve(process.env.SUPPLY_REF_DIR), 'raw', filename));
  }
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      return filePath;
    }
  }
  throw new Error(
    `Raw dataset ${filename} not found in data/raw. Run "npm run fetch:data".`
  );
}

/**
 * Resolve the directory containing raw upstream geospatial datasets.
 */
export function resolveRawDataDir(rootDir) {
  const candidates = [join(rootDir, 'data', 'raw')];
  if (process.env.SUPPLY_REF_DIR) {
    candidates.unshift(join(resolve(process.env.SUPPLY_REF_DIR), 'raw'));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'marnet_searoute.geojson'))) {
      return dir;
    }
  }
  throw new Error(
    'Raw geospatial datasets not found in data/raw. Run "npm run fetch:data".'
  );
}

/**
 * Resolve path to `geo/countries.geojson` from the local reference snapshot.
 */
export function resolveCountriesGeoJsonPath(rootDir) {
  const refDir = resolveSupplyRefDir(rootDir);
  const geoPath = join(refDir, 'geo', 'countries.geojson');
  if (existsSync(geoPath)) {
    return geoPath;
  }
  throw new Error(
    `countries.geojson not found at ${geoPath}.`
  );
}

/**
 * Map a canonical reference anchor to its short engine node ID.
 */
export function anchorToShortId(anchor) {
  if (!anchor) return '';
  switch (anchor.kind) {
    case 'country':
      return anchor.codes?.iso3166_1_alpha2 || anchor.id.split(':')[1];
    case 'city':
      return anchor.codes?.unlocode || anchor.id.split(':')[1].toUpperCase();
    case 'port':
      return anchor.codes?.unlocode || anchor.id.split(':')[1].toUpperCase();
    case 'airport':
      return anchor.codes?.iata || anchor.id.split(':')[1].toUpperCase();
    default:
      return anchor.id.split(':')[1] || anchor.id;
  }
}

/**
 * Load local reference snapshot (core + topology + source metadata) from `data/reference/`.
 */
export async function loadSupplyRef(rootDir) {
  const dir = resolveSupplyRefDir(rootDir);
  const readRequired = (path) => readFile(join(dir, path), 'utf8').then(JSON.parse).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Missing ${path} in ${dir}. Verify local data/reference snapshot.`, { cause: error });
  });
  const [
    anchors,
    manifestBytes,
    portGroups,
    chokepointBindings,
    landCorridors,
    zhNames,
    transferHubs,
    airFreighterLinks,
    upstreamDatasets,
  ] = await Promise.all([
    readFile(join(dir, 'anchors.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'manifest.json')),
    readFile(join(dir, 'port-groups.json'), 'utf8').then(JSON.parse).catch(() => ({})),
    readFile(join(dir, 'topology', 'chokepoint-bindings.json'), 'utf8').then(JSON.parse).catch(() => null),
    readFile(join(dir, 'topology', 'land-corridors.json'), 'utf8').then(JSON.parse).catch(() => null),
    readFile(join(dir, 'i18n', 'zh-names.json'), 'utf8').then(JSON.parse).catch(() => ({})),
    readFile(join(dir, 'topology', 'transfer-hubs.json'), 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`Missing topology/transfer-hubs.json in ${dir}. Verify local data/reference snapshot.`, { cause: error });
    }),
    readRequired('topology/air-freighter-links.json'),
    readFile(join(dir, 'sources', 'upstream-datasets.json'), 'utf8')
      .then(JSON.parse)
      .catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error))),
  ]);

  let rawDir = null;
  try {
    rawDir = resolveRawDataDir(rootDir);
  } catch {
    rawDir = null;
  }

  return {
    dir,
    anchors,
    manifest: JSON.parse(manifestBytes),
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    portGroups,
    chokepointBindings,
    landCorridors,
    zhNames,
    transferHubs,
    airFreighterLinks,
    upstreamDatasets,
    countriesGeoPath: join(dir, 'geo', 'countries.geojson'),
    rawDir,
  };
}
