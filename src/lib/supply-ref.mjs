import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const DEFAULT_REF_REPO = process.env.SUPPLY_REF_REPO || 'sin3000x/supply-network-reference';
export const DEFAULT_REF_VERSION = process.env.SUPPLY_REF_VERSION || 'v1.5.2';
export const DEFAULT_REF_PACKS = ['core', 'topology', 'geo-raw'];
export const SUPPORTED_REF_PACKS = ['core', 'topology', 'geo-raw', 'catalog-ports', 'catalog-airports'];

/**
 * Resolve the directory containing compiled `supply-network-reference` dist files.
 */
export function resolveSupplyRefDir(rootDir) {
  if (process.env.SUPPLY_REF_DIR) {
    return resolve(process.env.SUPPLY_REF_DIR);
  }
  const localDir = join(rootDir, 'data', 'supply-network-reference');
  if (existsSync(join(localDir, 'anchors.json'))) {
    return localDir;
  }
  const siblingDistDir = resolve(rootDir, '..', 'supply-network-reference', 'dist');
  if (existsSync(join(siblingDistDir, 'anchors.json'))) {
    return siblingDistDir;
  }
  throw new Error(
    'supply-network-reference data not found. Run "npm run fetch:data" or set SUPPLY_REF_DIR.'
  );
}

/**
 * Resolve path to an individual raw upstream dataset file across v1.3.0+ geo-raw,
 * local `data/raw/`, and sibling `supply-network-reference/raw/` directories.
 */
export function resolveRawFilePath(rootDir, filename) {
  const refDir = resolveSupplyRefDir(rootDir);
  const candidates = [
    join(refDir, 'raw', filename),
    join(rootDir, 'data', 'raw', filename),
    resolve(rootDir, '..', 'supply-network-reference', 'raw', filename),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      return filePath;
    }
  }
  throw new Error(
    `Raw dataset ${filename} not found. Run "npm run fetch:data".`
  );
}

/**
 * Resolve the directory containing raw upstream geospatial datasets.
 */
export function resolveRawDataDir(rootDir) {
  const refDir = resolveSupplyRefDir(rootDir);
  const candidates = [
    join(refDir, 'raw'),
    resolve(rootDir, '..', 'supply-network-reference', 'raw'),
    join(rootDir, 'data', 'raw'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'marnet_searoute.geojson'))) {
      return dir;
    }
  }
  throw new Error(
    'supply-network-reference geo-raw data not found. Run "npm run fetch:data".'
  );
}

/**
 * Resolve path to `geo/countries.geojson` from `supply-network-reference` topology pack.
 */
export function resolveCountriesGeoJsonPath(rootDir) {
  const refDir = resolveSupplyRefDir(rootDir);
  const geoPath = join(refDir, 'geo', 'countries.geojson');
  if (existsSync(geoPath)) {
    return geoPath;
  }
  throw new Error(
    `countries.geojson not found at ${geoPath}. Ensure supply-network-reference v1.2.0+ topology pack is synced.`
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
 * Load core + topology from supply-network-reference, including routing topology and upstream source metadata.
 */
export async function loadSupplyRef(rootDir) {
  const dir = resolveSupplyRefDir(rootDir);
  const readRequired = (path) => readFile(join(dir, path), 'utf8').then(JSON.parse).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Missing ${path} in ${dir}. Sync supply-network-reference v1.4.0+ with npm run fetch:data.`, { cause: error });
  });
  const [
    anchors,
    sites,
    lanes,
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
    readFile(join(dir, 'sites.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'lanes.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'manifest.json')),
    readFile(join(dir, 'port-groups.json'), 'utf8').then(JSON.parse).catch(() => ({})),
    readFile(join(dir, 'topology', 'chokepoint-bindings.json'), 'utf8').then(JSON.parse).catch(() => null),
    readFile(join(dir, 'topology', 'land-corridors.json'), 'utf8').then(JSON.parse).catch(() => null),
    readFile(join(dir, 'i18n', 'zh-names.json'), 'utf8').then(JSON.parse).catch(() => ({})),
    readFile(join(dir, 'topology', 'transfer-hubs.json'), 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`Missing topology/transfer-hubs.json in ${dir}. Supply-network-reference v1.2.0+ with the topology pack is required.`, { cause: error });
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
    sites,
    lanes,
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

/**
 * Convert reference sites and lanes into precompute / cohort OD pairs.
 */
export function buildCohortPairsFromRef(sites, lanes, anchors) {
  const siteById = new Map((sites ?? []).map((s) => [s.id, s]));
  const anchorById = new Map((anchors ?? []).map((a) => [a.id, a]));

  const pairs = [];
  for (const lane of lanes ?? []) {
    const originSite = siteById.get(lane.origin);
    const destSite = siteById.get(lane.destination);
    if (!originSite || !destSite) continue;

    const originAnchor = anchorById.get(originSite.anchor);
    const destAnchor = anchorById.get(destSite.anchor);
    if (!originAnchor || !destAnchor) continue;

    pairs.push({
      lane_id: lane.id,
      origin_id: originSite.id,
      origin_name: originSite.name?.zh ?? originAnchor.name?.zh ?? originSite.id,
      origin_city: anchorToShortId(originAnchor),
      origin_country: originAnchor.country ?? '',
      upstream_country: lane.upstream_country ?? null,
      dest_wh: destSite.id,
      dest_name: destSite.name?.zh ?? destAnchor.name?.zh ?? destSite.id,
      dest_city: anchorToShortId(destAnchor),
      dest_country: destAnchor.country ?? '',
    });
  }
  return pairs;
}
