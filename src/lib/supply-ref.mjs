import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const DEFAULT_REF_REPO = process.env.SUPPLY_REF_REPO || 'sin3000x/supply-network-reference';
export const DEFAULT_REF_VERSION = process.env.SUPPLY_REF_VERSION || 'v1.0.0';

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
 * Load anchors, sites, lanes, and optional manifest from supply-network-reference.
 */
export async function loadSupplyRef(rootDir) {
  const dir = resolveSupplyRefDir(rootDir);
  const [anchors, sites, lanes, manifest] = await Promise.all([
    readFile(join(dir, 'anchors.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'sites.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'lanes.json'), 'utf8').then(JSON.parse),
    readFile(join(dir, 'manifest.json'), 'utf8').then(JSON.parse).catch(() => null),
  ]);
  return { dir, anchors, sites, lanes, manifest };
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
      upstream_country: null,
      dest_wh: destSite.id,
      dest_name: destSite.name?.zh ?? destAnchor.name?.zh ?? destSite.id,
      dest_city: anchorToShortId(destAnchor),
      dest_country: destAnchor.country ?? '',
    });
  }
  return pairs;
}
