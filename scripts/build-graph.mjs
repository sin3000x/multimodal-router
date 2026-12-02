import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decimateCoords, haversineKm, normalizeLon } from '../src/engine/geo.mjs';
import { crossesOpenSea } from '../src/engine/land-mask.mjs';
import { anchorToShortId, loadSupplyRef, resolveRawFilePath } from '../src/lib/supply-ref.mjs';
import { atomicWriteCompiledFile, BASELINE_COMPILED_DIR, RUNTIME_COMPILED_DIR } from '../src/lib/compiled-data.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const COMPILED_DIR = process.argv.includes('--baseline') ? BASELINE_COMPILED_DIR : RUNTIME_COMPILED_DIR;

const REF_TO_PASSAGE_ID = {
  'chokepoint:bab-el-mandeb': 'CP_BAB',
  'chokepoint:suez-canal': 'CP_SUEZ',
  'chokepoint:strait-of-hormuz': 'CP_HORMUZ',
  'chokepoint:strait-of-malacca': 'CP_MALACCA',
  'chokepoint:sunda-strait': 'CP_SUNDA',
  'chokepoint:cape-of-good-hope': 'CP_CAPE',
  'chokepoint:strait-of-gibraltar': 'CP_GIBRALTAR',
  'chokepoint:panama-canal': 'CP_PANAMA',
  'chokepoint:bosporus': 'CP_BOSPHORUS',
  'chokepoint:dardanelles': 'CP_DARDANELLES',
  'chokepoint:bering-strait': 'CP_BERING',
  'chokepoint:northwest-passage': 'CP_NORTHWEST',
  'chokepoint:strait-of-magellan': 'CP_MAGELLAN',
  'airspace:russia': 'AS_RUSSIA',
  'airspace:middle-east': 'AS_MIDEAST',
  'airspace:gulf-and-saudi': 'AS_GULF',
  'airspace:ukraine': 'AS_UKRAINE',
};

const MAJOR_CHOKEPOINTS = new Set([
  'CP_BAB', 'CP_SUEZ', 'CP_HORMUZ', 'CP_MALACCA',
  'CP_CAPE', 'CP_GIBRALTAR', 'CP_PANAMA', 'CP_BOSPHORUS',
]);

const MAJOR_AIR_CARGO_HUBS = new Set([
  'HKG', 'PVG', 'CAN', 'SZX', 'EHU', 'ICN', 'NRT', 'TPE', 'SIN', 'BKK', 'DEL',
  'DXB', 'DWC', 'DOH', 'RUH', 'IST', 'FRA', 'AMS', 'LHR', 'CDG', 'LGG', 'LUX',
  'LEJ', 'MXP', 'MAD', 'ANC', 'LAX', 'ORD', 'JFK', 'MIA', 'MEM', 'CVG', 'SDF',
  'ADD', 'NBO', 'JNB', 'CAI', 'GRU', 'BOG', 'SCL', 'MEX',
]);

// Historical IDs preserved in `legacyIds` and `aliases` for backward compatibility
const LEGACY_ID_MAP = {
  CNSNZ: ['CNSZX', 'CITY_SZ'],
  CNGGZ: ['CNCAN', 'CITY_GZ'],
  IDBTM: ['IDBTH', 'CITY_BTH'],
  HKHKG: ['CITY_HK'],
  AEDXB: ['CITY_DXB'],
  NLAMS: ['CITY_AMS'],
  HUBUD: ['CITY_BUD'],
  TRIST: ['CITY_IST'],
  GBLON: ['CITY_LON'],
  ESMAD: ['CITY_MAD'],
  ITROM: ['CITY_ROM'],
  PLWAW: ['CITY_WAW'],
  ZAJNB: ['CITY_JNB'],
  SARUH: ['CITY_RUH'],
  EGCAI: ['CITY_CAI'],
  KWKWI: ['CITY_KWI'],
  QADOH: ['CITY_DOH'],
  MXMEX: ['CITY_MEX'],
  COBOG: ['CITY_BOG'],
  CLSCL: ['CITY_SCL'],
  PELIM: ['CITY_LIM'],
  BRSAO: ['CITY_SAO'],
  RUMOW: ['CITY_MOW'],
  MYKUL: ['CITY_KUL'],
  PHMNL: ['CITY_MNL'],
  THBKK: ['CITY_BKK'],
  IDJKT: ['CITY_JKT'],
  JPTYO: ['CITY_TYO'],
  OMMCT: ['CITY_MCT'],
  ETADD: ['CITY_ADD'],
  JOAMM: ['CITY_AMM'],
  CNYTN: ['PORT_YANTIAN'],
  SZX: ['AP_SZX'],
  CN: ['CTY_CN'],
};

function roundCoord(val) {
  const r = +Number(val).toFixed(4);
  return Object.is(r, -0) ? 0 : r;
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (!lines.length) return [];
  const headers = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCsvLine(lines[i]);
    if (values.length < headers.length) continue;
    const row = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = values[j];
    }
    rows.push(row);
  }
  return rows;
}

function buildMarnetGraph(marnetGeo, passageMap) {
  const vertexIndexByKey = new Map();
  const vertices = [];
  const edges = [];

  const normCoord = ([lon, lat]) => {
    let nLon = roundCoord(normalizeLon(lon));
    if (nLon >= 180) nLon = -180;
    return [nLon, roundCoord(lat)];
  };
  const coordKey = ([lon, lat]) => `${lon},${lat}`;

  const lines = [];
  for (const feature of marnetGeo.features ?? []) {
    const geom = feature.geometry;
    if (!geom) continue;
    const rawPassage = feature.properties?.passage ?? null;
    if (geom.type === 'LineString') {
      lines.push({ coords: geom.coordinates.map(normCoord), rawPassage });
    } else if (geom.type === 'MultiLineString') {
      for (const ls of geom.coordinates ?? []) {
        lines.push({ coords: ls.map(normCoord), rawPassage });
      }
    }
  }

  const featCount = new Map();
  const endpointKeys = new Set();
  for (const { coords } of lines) {
    if (coords.length < 2) continue;
    endpointKeys.add(coordKey(coords[0]));
    endpointKeys.add(coordKey(coords[coords.length - 1]));
    const seen = new Set();
    for (const c of coords) {
      const k = coordKey(c);
      if (!seen.has(k)) {
        seen.add(k);
        featCount.set(k, (featCount.get(k) || 0) + 1);
      }
    }
  }

  function getOrCreateVertex([nLon, nLat]) {
    const key = `${nLon},${nLat}`;
    const existing = vertexIndexByKey.get(key);
    if (existing !== undefined) return existing;
    const id = vertices.length;
    vertices.push({ id, lon: nLon, lat: nLat });
    vertexIndexByKey.set(key, id);
    return id;
  }

  for (const { coords, rawPassage } of lines) {
    if (coords.length < 2) continue;
    const passage = rawPassage ? (passageMap.get(rawPassage) ?? rawPassage) : null;
    let segStart = 0;
    for (let i = 1; i < coords.length; i++) {
      const k = coordKey(coords[i]);
      const isJunction =
        i === coords.length - 1 || endpointKeys.has(k) || (featCount.get(k) || 0) > 1;
      if (!isJunction) continue;

      const sub = coords.slice(segStart, i + 1);
      const u = getOrCreateVertex(sub[0]);
      const v = getOrCreateVertex(sub[sub.length - 1]);
      segStart = i;
      if (u === v) continue;

      let distanceKm = 0;
      for (let j = 1; j < sub.length; j++) {
        distanceKm += haversineKm(sub[j - 1][0], sub[j - 1][1], sub[j][0], sub[j][1]);
      }

      const edgeId = edges.length;
      edges.push({
        id: edgeId,
        u,
        v,
        distanceKm: +distanceKm.toFixed(3),
        passage,
        rawPassage,
        coords: decimateCoords(sub, 6),
      });
    }
  }

  const adjacency = Array.from({ length: vertices.length }, () => []);
  for (const edge of edges) {
    adjacency[edge.u].push({ to: edge.v, edgeId: edge.id, reverse: false });
    adjacency[edge.v].push({ to: edge.u, edgeId: edge.id, reverse: true });
  }

  const visited = new Uint8Array(vertices.length);
  const componentSizes = [];
  for (let i = 0; i < vertices.length; i++) {
    if (visited[i]) continue;
    let size = 0;
    const queue = [i];
    visited[i] = 1;
    while (queue.length) {
      const curr = queue.pop();
      size++;
      for (const next of adjacency[curr]) {
        if (!visited[next.to]) {
          visited[next.to] = 1;
          queue.push(next.to);
        }
      }
    }
    componentSizes.push(size);
  }
  componentSizes.sort((a, b) => b - a);

  return { vertices, edges, adjacency, componentSizes };
}

const ISO3_FALLBACK = {
  CHN: 'CN', USA: 'US', CAN: 'CA', MEX: 'MX', RUS: 'RU', ARE: 'AE', SAU: 'SA',
  OMN: 'OM', QAT: 'QA', KWT: 'KW', BHR: 'BH', IRN: 'IR', IRQ: 'IQ', JOR: 'JO',
  ISR: 'IL', EGY: 'EG', DJI: 'DJ', ETH: 'ET', KEN: 'KE', UGA: 'UG', TZA: 'TZ',
  ZMB: 'ZM', ZAF: 'ZA', GBR: 'GB', FRA: 'FR', DEU: 'DE', NLD: 'NL',
};

function round3(val) {
  const r = +Number(val).toFixed(3);
  return Object.is(r, -0) ? 0 : r;
}

function buildRoadGraph(roadsGeo, iso3ToIso2) {
  const normPt = ([lon, lat]) => {
    let nLon = round3(normalizeLon(lon));
    if (nLon >= 180) nLon = -180;
    return [nLon, round3(lat)];
  };
  const ptKey = ([lon, lat]) => `${lon},${lat}`;

  const rawLines = [];
  for (const feature of roadsGeo.features ?? []) {
    const props = feature.properties ?? {};
    if (props.featurecla !== 'Road') continue;
    if (/ferry/i.test(props.type ?? '') || props.level === 'U/C') continue;
    const rank = Number(props.scalerank ?? 99);
    if (props.continent === 'North America' && rank > 6) continue;
    if (props.continent === 'Europe' && rank > 7) continue;

    const a3 = (props.sov_a3 || props.adm0_a3 || '').toUpperCase();
    const cc = iso3ToIso2.get(a3) ?? ISO3_FALLBACK[a3] ?? '';

    const geom = feature.geometry;
    if (!geom) continue;
    const lsList =
      geom.type === 'LineString'
        ? [geom.coordinates]
        : geom.type === 'MultiLineString'
          ? geom.coordinates
          : [];
    for (const rawCoords of lsList) {
      const coords = [];
      for (const pt of rawCoords ?? []) {
        if (!Number.isFinite(pt?.[0]) || !Number.isFinite(pt?.[1])) continue;
        const p = normPt(pt);
        const prev = coords[coords.length - 1];
        if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) coords.push(p);
      }
      if (coords.length >= 2) rawLines.push({ coords, cc });
    }
  }

  const lineTouchCount = new Map();
  const cellDeg = 0.05;
  const numCols = Math.ceil(360 / cellDeg);
  const grid = new Map();

  for (let li = 0; li < rawLines.length; li++) {
    const seen = new Set();
    for (const p of rawLines[li].coords) {
      const k = ptKey(p);
      if (!seen.has(k)) {
        seen.add(k);
        lineTouchCount.set(k, (lineTouchCount.get(k) || 0) + 1);
      }
      const cx = Math.floor((p[0] + 180) / cellDeg);
      const cy = Math.floor((p[1] + 90) / cellDeg);
      const gk = `${cx},${cy}`;
      if (!grid.has(gk)) grid.set(gk, []);
      grid.get(gk).push({ p, k, li });
    }
  }

  // Weld dangling endpoints to nearby points on other lines (<= 3.5 km, overland)
  for (let li = 0; li < rawLines.length; li++) {
    const coords = rawLines[li].coords;
    for (const isEnd of [false, true]) {
      const p = isEnd ? coords[coords.length - 1] : coords[0];
      const pk = ptKey(p);
      if ((lineTouchCount.get(pk) || 0) !== 1) continue;

      const cx = Math.floor((p[0] + 180) / cellDeg);
      const cy = Math.floor((p[1] + 90) / cellDeg);
      let best = null;
      let bestKm = 3.5;

      for (let dx = -1; dx <= 1; dx++) {
        const wx = ((cx + dx) % numCols + numCols) % numCols;
        for (let dy = -1; dy <= 1; dy++) {
          for (const cand of grid.get(`${wx},${cy + dy}`) ?? []) {
            if (cand.li === li || cand.k === pk) continue;
            const d = haversineKm(p[0], p[1], cand.p[0], cand.p[1]);
            if (d <= bestKm && !crossesOpenSea(p, cand.p)) {
              bestKm = d;
              best = cand;
            }
          }
        }
      }
      if (best) {
        if (isEnd) coords.push(best.p);
        else coords.unshift(best.p);
        lineTouchCount.set(best.k, (lineTouchCount.get(best.k) || 0) + 1);
      }
    }
  }

  const vIndexByKey = new Map();
  const rawVertices = [];
  function getOrCreateV(p) {
    const k = ptKey(p);
    const existing = vIndexByKey.get(k);
    if (existing !== undefined) return existing;
    const id = rawVertices.length;
    rawVertices.push({ id, lon: p[0], lat: p[1] });
    vIndexByKey.set(k, id);
    return id;
  }

  const edgeMap = new Map();
  for (const { coords, cc } of rawLines) {
    let segStart = 0;
    for (let i = 1; i < coords.length; i++) {
      const isJunction = i === coords.length - 1 || (lineTouchCount.get(ptKey(coords[i])) || 0) > 1;
      if (!isJunction) continue;

      const sub = coords.slice(segStart, i + 1);
      segStart = i;
      const u = getOrCreateV(sub[0]);
      const v = getOrCreateV(sub[sub.length - 1]);
      if (u === v) continue;

      let distanceKm = 0;
      for (let j = 1; j < sub.length; j++) {
        distanceKm += haversineKm(sub[j - 1][0], sub[j - 1][1], sub[j][0], sub[j][1]);
      }

      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      const existing = edgeMap.get(key);
      if (!existing || distanceKm < existing.distanceKm) {
        edgeMap.set(key, {
          u,
          v,
          distanceKm: +distanceKm.toFixed(2),
          cc,
          coords: sub,
          alive: true,
        });
      }
    }
  }

  // Degree-2 chain contraction (same country code)
  const rawEdges = [...edgeMap.values()];
  const adj = Array.from({ length: rawVertices.length }, () => []);
  for (let ei = 0; ei < rawEdges.length; ei++) {
    adj[rawEdges[ei].u].push(ei);
    adj[rawEdges[ei].v].push(ei);
  }

  for (let w = 0; w < rawVertices.length; w++) {
    const inc = adj[w].filter((ei) => rawEdges[ei].alive);
    if (inc.length !== 2) continue;
    const [e1Idx, e2Idx] = inc;
    const e1 = rawEdges[e1Idx];
    const e2 = rawEdges[e2Idx];
    if (e1.cc !== e2.cc) continue;

    const a = e1.u === w ? e1.v : e1.u;
    const b = e2.u === w ? e2.v : e2.u;
    if (a === b) continue;

    const c1 = e1.v === w ? e1.coords : [...e1.coords].reverse();
    const c2 = e2.u === w ? e2.coords : [...e2.coords].reverse();
    const mergedCoords = [...c1, ...c2.slice(1)];
    const mergedDist = +(e1.distanceKm + e2.distanceKm).toFixed(2);

    e1.alive = false;
    e2.alive = false;

    const newIdx = rawEdges.length;
    rawEdges.push({
      u: a,
      v: b,
      distanceKm: mergedDist,
      cc: e1.cc,
      coords: mergedCoords,
      alive: true,
    });
    adj[a] = adj[a].filter((ei) => ei !== e1Idx && ei !== e2Idx);
    adj[b] = adj[b].filter((ei) => ei !== e1Idx && ei !== e2Idx);
    adj[a].push(newIdx);
    adj[b].push(newIdx);
  }

  // Deduplicate parallel edges after contraction and compact vertices/edges
  const bestAfter = new Map();
  for (const e of rawEdges) {
    if (!e.alive) continue;
    const key = e.u < e.v ? `${e.u}:${e.v}` : `${e.v}:${e.u}`;
    const prev = bestAfter.get(key);
    if (!prev || e.distanceKm < prev.distanceKm) bestAfter.set(key, e);
  }

  const oldToNew = new Map();
  const vertices = [];
  function remap(oldId) {
    if (oldToNew.has(oldId)) return oldToNew.get(oldId);
    const id = vertices.length;
    const ov = rawVertices[oldId];
    vertices.push({ id, lon: ov.lon, lat: ov.lat, comp: -1 });
    oldToNew.set(oldId, id);
    return id;
  }

  const edges = [];
  for (const e of bestAfter.values()) {
    const u = remap(e.u);
    const v = remap(e.v);
    if (u === v) continue;
    const maxPts = Math.min(12, Math.max(2, Math.ceil(e.distanceKm / 45)));
    edges.push({
      u,
      v,
      distanceKm: e.distanceKm,
      cc: e.cc,
      coords: decimateCoords(e.coords, maxPts),
    });
  }

  // Connected components sorted largest first (comp = 0 is largest)
  const compAdj = Array.from({ length: vertices.length }, () => []);
  for (const e of edges) {
    compAdj[e.u].push(e.v);
    compAdj[e.v].push(e.u);
  }
  const rawComps = [];
  const visited = new Uint8Array(vertices.length);
  for (let i = 0; i < vertices.length; i++) {
    if (visited[i]) continue;
    const members = [];
    const queue = [i];
    visited[i] = 1;
    while (queue.length) {
      const curr = queue.pop();
      members.push(curr);
      for (const next of compAdj[curr]) {
        if (!visited[next]) {
          visited[next] = 1;
          queue.push(next);
        }
      }
    }
    rawComps.push(members);
  }
  rawComps.sort((a, b) => b.length - a.length);
  const componentSizes = rawComps.map((c) => c.length);
  for (let cid = 0; cid < rawComps.length; cid++) {
    for (const vid of rawComps[cid]) vertices[vid].comp = cid;
  }

  return { vertices, edges, componentSizes };
}

function buildSpatialGrid(vertices, cellDeg = 2) {
  const buckets = new Map();
  for (const v of vertices) {
    const cx = Math.floor((v.lon + 180) / cellDeg);
    const cy = Math.floor((v.lat + 90) / cellDeg);
    const key = `${cx},${cy}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(v);
  }
  const numCols = Math.ceil(360 / cellDeg);

  return function snapToGraph(lon, lat, maxKm = 220, { checkOverland = false } = {}) {
    const nLon = normalizeLon(lon);
    const cx = Math.floor((nLon + 180) / cellDeg);
    const cy = Math.floor((lat + 90) / cellDeg);
    const candidates = [];

    for (const radius of [1, 2, 4, 6]) {
      for (let dx = -radius; dx <= radius; dx++) {
        const wx = ((cx + dx) % numCols + numCols) % numCols;
        for (let dy = -radius; dy <= radius; dy++) {
          const list = buckets.get(`${wx},${cy + dy}`);
          if (!list) continue;
          for (const v of list) {
            const d = haversineKm(nLon, lat, v.lon, v.lat);
            if (d <= maxKm) candidates.push({ v, d });
          }
        }
      }
      if (candidates.length > 0) break;
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => a.d - b.d);
    if (!checkOverland) {
      return { marnetVertexId: candidates[0].v.id, snapDistanceKm: +candidates[0].d.toFixed(2) };
    }
    for (const { v, d } of candidates) {
      if (!crossesOpenSea([nLon, lat], [v.lon, v.lat])) {
        return { vertexId: v.id, snapDistanceKm: +d.toFixed(2) };
      }
    }
    return null;
  };
}

function buildAirnet(airlineRoutesRaw, nodesById, freighterLinks) {
  const isAirport = (id) => {
    const n = nodesById.get(id);
    return Boolean(n && (n.type === 'airport' || n.type === 'hub_airport'));
  };
  const edgeMap = new Map();
  const degree = new Map();

  for (const [rawFrom, entry] of Object.entries(airlineRoutesRaw ?? {})) {
    const from = rawFrom.trim().toUpperCase();
    if (!isAirport(from)) continue;
    for (const r of entry?.routes ?? []) {
      const to = String(r?.iata ?? '').trim().toUpperCase();
      if (!to || to === from || !isAirport(to)) continue;
      const key = from < to ? `${from}:${to}` : `${to}:${from}`;
      const carriers = Math.max(1, r.carriers?.length || 1);
      const prev = edgeMap.get(key);
      if (!prev) {
        edgeMap.set(key, { u: from < to ? from : to, v: from < to ? to : from, carriers, freighter: 0 });
      } else if (carriers > prev.carriers) {
        prev.carriers = carriers;
      }
    }
  }

  for (const [rawA, rawB] of freighterLinks) {
    const a = rawA.toUpperCase();
    const b = rawB.toUpperCase();
    if (a === b || !isAirport(a) || !isAirport(b)) continue;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const prev = edgeMap.get(key);
    if (!prev) {
      edgeMap.set(key, { u: a < b ? a : b, v: a < b ? b : a, carriers: 3, freighter: 1 });
    } else {
      prev.freighter = 1;
      prev.carriers = Math.max(prev.carriers, 3);
    }
  }

  const edges = [];
  for (const e of edgeMap.values()) {
    edges.push([e.u, e.v, e.carriers, e.freighter]);
    degree.set(e.u, (degree.get(e.u) || 0) + 1);
    degree.set(e.v, (degree.get(e.v) || 0) + 1);
  }

  for (const [id, deg] of degree.entries()) {
    const n = nodesById.get(id);
    if (n) n.routeCount = deg;
  }

  return { edges };
}

function perpDistSq(pt, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (pt[0] - a[0]) ** 2 + (pt[1] - a[1]) ** 2;
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return (pt[0] - (a[0] + t * dx)) ** 2 + (pt[1] - (a[1] + t * dy)) ** 2;
}

function douglasPeucker(pts, tolSq) {
  if (pts.length <= 2) return pts;
  let maxDist = 0;
  let idx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDistSq(pts[i], pts[0], pts[pts.length - 1]);
    if (d > maxDist) {
      maxDist = d;
      idx = i;
    }
  }
  if (maxDist > tolSq) {
    const left = douglasPeucker(pts.slice(0, idx + 1), tolSq);
    const right = douglasPeucker(pts.slice(idx), tolSq);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts[pts.length - 1]];
}

function simplifyRing(ring, tolerance = 0.2) {
  if (!Array.isArray(ring) || ring.length < 4) return null;
  const simplified = douglasPeucker(ring, tolerance * tolerance);
  const base = simplified.length >= 4 ? simplified : ring;
  const rounded = base.map(([lon, lat]) => [+lon.toFixed(2), +lat.toFixed(2)]);
  const first = rounded[0];
  const last = rounded[rounded.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) rounded.push([first[0], first[1]]);
  return rounded.length >= 4 ? rounded : null;
}

function buildFirCatalog(firRaw) {
  const firById = new Map();
  const firs = [];
  for (const feature of firRaw?.features ?? []) {
    const props = feature.properties ?? {};
    const id = typeof props.id === 'string' ? props.id.trim().toUpperCase() : '';
    if (!id || id.includes('-')) continue;
    const geom = feature.geometry;
    const rawRings =
      geom?.type === 'Polygon'
        ? [geom.coordinates[0]]
        : geom?.type === 'MultiPolygon'
        ? geom.coordinates.map((p) => p[0])
        : [];
    const simplified = rawRings.map((r) => simplifyRing(r, 0.2)).filter(Boolean);
    const detailed = rawRings.map((r) => simplifyRing(r, 0.15)).filter(Boolean);
    if (!simplified.length) continue;

    firById.set(id, detailed.length ? detailed : simplified);
    const lon = Number(props.label_lon);
    const lat = Number(props.label_lat);
    firs.push({
      id,
      oceanic: props.oceanic === '1',
      ...(Number.isFinite(lon) && { lon: +lon.toFixed(2) }),
      ...(Number.isFinite(lat) && { lat: +lat.toFixed(2) }),
      region: props.region || null,
      polygons: simplified,
    });
  }
  return { firById, firs };
}

async function main() {
  const supplyRef = await loadSupplyRef(ROOT_DIR);
  const airlineSource = supplyRef.upstreamDatasets.find(({ name }) => name === 'airline_routes.json');
  const upstreamCommit = airlineSource?.url?.match(/\/([0-9a-f]{40})\/airline_routes\.json$/)?.[1];
  if (!upstreamCommit || !airlineSource.sha256 || !airlineSource.dataAsOf) {
    throw new Error('Missing airline_routes.json pin, SHA-256 or dataAsOf in sources/upstream-datasets.json.');
  }
  const { sha256, dataAsOf } = airlineSource;
  const rawPaths = {
    marnet_searoute: resolveRawFilePath(ROOT_DIR, 'marnet_searoute.geojson'),
    ports: resolveRawFilePath(ROOT_DIR, 'ports.geojson'),
    airports: resolveRawFilePath(ROOT_DIR, 'airports.csv'),
    ne_10m_roads: resolveRawFilePath(ROOT_DIR, 'ne_10m_roads.geojson'),
    airline_routes: resolveRawFilePath(ROOT_DIR, 'airline_routes.json'),
    fir_boundaries: (() => {
      try {
        return resolveRawFilePath(ROOT_DIR, 'fir_boundaries.geojson');
      } catch {
        return null;
      }
    })(),
  };
  const refAnchorById = new Map(supplyRef.anchors.map((a) => [a.id, a]));
  const transferHubs = supplyRef.transferHubs;
  const portTiers = new Map(transferHubs.ports
    .filter(({ portTier }) => portTier !== undefined)
    .map(({ port, portTier }) => [port, portTier]));
  const isSeaHub = (code) => portTiers.has(`port:${code}`);
  const computePortTier = (code, curated) => portTiers.get(`port:${code}`) ?? (curated ? 2 : 3);
  const shortRefId = (id) => anchorToShortId(refAnchorById.get(id));
  const seaAirTransfers = {
    routingMaxKm: transferHubs.seaAirRoutingMaxKm,
    hubs: transferHubs.seaAirHubs.map(({ airport, ports, maxDistanceKm }) => ({
      airportId: shortRefId(airport),
      portIds: ports.map(shortRefId),
      maxDistanceKm,
    })),
  };
  const routingOverrides = JSON.parse(await readFile(
    join(ROOT_DIR, 'data', 'curated', 'ref-routing-overrides.json'), 'utf8'
  ));
  const publicNetworkAnchors = new Set(routingOverrides.publicNetworkAnchors);
  const omittedFieldsByAnchor = new Map(routingOverrides.omitForRouting.flatMap(
    ({ anchors, fields }) => anchors.map((id) => [id, fields])
  ));

  const [marnetRaw, portsRaw, airportsCsv, roadsRaw, airlineRoutesRaw, countriesRaw, firRaw] =
    await Promise.all([
      readFile(rawPaths.marnet_searoute, 'utf8').then(JSON.parse),
      readFile(rawPaths.ports, 'utf8').then(JSON.parse),
      readFile(rawPaths.airports, 'utf8'),
      readFile(rawPaths.ne_10m_roads, 'utf8').then(JSON.parse),
      readFile(rawPaths.airline_routes).then((bytes) => {
        if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
          throw new Error(`SHA-256 mismatch for ${rawPaths.airline_routes}. Run npm run fetch:data to sync the pinned airline snapshot.`);
        }
        return JSON.parse(bytes);
      }),
      readFile(supplyRef.countriesGeoPath, 'utf8').then(JSON.parse),
      rawPaths.fir_boundaries
        ? readFile(rawPaths.fir_boundaries, 'utf8').then(JSON.parse).catch(() => null)
        : Promise.resolve(null),
    ]);

  const bindings = supplyRef.chokepointBindings;
  const corridorsCfg = supplyRef.landCorridors;
  if (!bindings || !corridorsCfg) {
    throw new Error('Missing topology files (chokepoint-bindings.json / land-corridors.json) in supply-network-reference.');
  }

  if (!bindings.defaultClosedAirspaces?.length ||
      bindings.defaultClosedAirspaces.some((id) => !bindings.airspaces?.[id])) {
    throw new Error('Missing defaultClosedAirspaces or their bindings in topology/chokepoint-bindings.json.');
  }
  for (const [id, cfg] of Object.entries(bindings.airspaces)) {
    if (!Number.isFinite(cfg.detourFactor) || cfg.detourFactor < 1) {
      throw new Error(`Missing or invalid detourFactor for ${id} in topology/chokepoint-bindings.json.`);
    }
  }
  const defaultClosedSet = new Set(bindings.defaultClosedAirspaces);
  const chokepointsCfg = {
    passages: Object.entries(bindings.marnetPassage ?? {}).map(([refId, marnetPassage]) => {
      const anchor = refAnchorById.get(refId);
      const id = REF_TO_PASSAGE_ID[refId] ?? refId;
      return {
        id,
        refId,
        marnetPassage,
        type: 'chokepoint',
        name_zh: anchor?.name?.zh ?? id,
        name_en: anchor?.name?.en ?? id,
        lon: anchor?.lon ?? 0,
        lat: anchor?.lat ?? 0,
        major: MAJOR_CHOKEPOINTS.has(id),
        region: anchor?.region ?? null,
        aliases: anchor?.aliases ?? [],
      };
    }),
    coupledPassages: Object.fromEntries(
      Object.entries(bindings.coupledPassages ?? {}).map(([refId, list]) => [
        REF_TO_PASSAGE_ID[refId] ?? refId,
        list.map((c) => REF_TO_PASSAGE_ID[c] ?? c),
      ])
    ),
    airspaces: Object.entries(bindings.airspaces ?? {})
      .filter(([refId]) => !defaultClosedSet.has(refId))
      .map(([refId, cfg]) => {
        const anchor = refAnchorById.get(refId);
        const id = REF_TO_PASSAGE_ID[refId] ?? refId;
        return {
          id,
          refId,
          type: 'airspace',
          name_zh: anchor?.name?.zh ?? id,
          name_en: anchor?.name?.en ?? id,
          lon: anchor?.lon ?? 0,
          lat: anchor?.lat ?? 0,
          region: anchor?.region ?? null,
          firs: cfg.firs ?? [],
          boxes: cfg.boxes ?? [],
          detourFactor: cfg.detourFactor,
          aliases: anchor?.aliases ?? [],
        };
      }),
    defaultClosedAirspaces: [...defaultClosedSet].map((refId) => {
      const anchor = refAnchorById.get(refId);
      const cfg = bindings.airspaces?.[refId] ?? {};
      const id = REF_TO_PASSAGE_ID[refId] ?? refId;
      return {
        id,
        refId,
        name_zh: anchor?.name?.zh ?? id,
        name_en: anchor?.name?.en ?? id,
        firs: cfg.firs ?? [],
        boxes: cfg.boxes ?? [],
        detourFactor: cfg.detourFactor,
      };
    }),
  };

  const { firById, firs } = buildFirCatalog(firRaw);
  for (const as of [...(chokepointsCfg.airspaces ?? []), ...(chokepointsCfg.defaultClosedAirspaces ?? [])]) {
    if (!as.firs?.length) continue;
    const polygons = [];
    for (const firId of as.firs) {
      const rings = firById.get(firId);
      if (rings) polygons.push(...rings);
    }
    if (polygons.length) as.polygons = polygons;
  }

  const iso3ToIso2 = new Map();
  for (const f of countriesRaw.features ?? []) {
    const a3 = f.properties?.['ISO3166-1-Alpha-3'];
    const a2 = f.properties?.['ISO3166-1-Alpha-2'];
    if (a3 && a2 && a2 !== '-99') iso3ToIso2.set(a3.toUpperCase(), a2.toUpperCase());
  }

  const passageMap = new Map(
    chokepointsCfg.passages.map((cp) => [cp.marnetPassage, cp.id])
  );
  const marnet = buildMarnetGraph(marnetRaw, passageMap);
  const snapToMarnet = buildSpatialGrid(marnet.vertices);
  const roadnet = buildRoadGraph(roadsRaw, iso3ToIso2);
  const snapToRoadnet = buildSpatialGrid(roadnet.vertices, 1.5);

  const nodesById = new Map();
  const portByCode = new Map();
  const airportByCode = new Map();

  function registerNode(node) {
    const existing = nodesById.get(node.id);
    if (existing) {
      // Check intentional UN/LOCODE multi-function unification (e.g. city+port, city+ferry_port/hub)
      const isMultiFunctionUnlocode =
        existing.codeStandard === 'UN/LOCODE' &&
        node.codeStandard === 'UN/LOCODE' &&
        (existing.type === 'port' || node.type === 'port' ||
          ((existing.type === 'city' || node.type === 'city') &&
            (existing.type === 'ferry_port' || node.type === 'ferry_port' ||
             existing.type === 'hub' || node.type === 'hub')));
      const isSameType = existing.type === node.type;
      if (!isMultiFunctionUnlocode && !isSameType) {
        throw new Error(
          `Canonical node ID collision on "${node.id}": ${existing.type} (${existing.name_en}) vs ${node.type} (${node.name_en})`
        );
      }

      const mergedFunctions = new Set([
        ...(existing.functions ?? [existing.type]),
        ...(node.functions ?? [node.type]),
      ]);
      const isRailOverride =
        existing.type === 'city' && (node.type === 'ferry_port' || node.type === 'hub');
      const preferType = isRailOverride
        ? node.type
        : existing.curated ? existing.type : node.curated ? node.type : existing.type;

      const mergedRefIds = [...new Set([
        ...(existing.refIds ?? (existing.refId ? [existing.refId] : [])),
        ...(node.refIds ?? (node.refId ? [node.refId] : [])),
      ])];

      const merged = {
        ...existing,
        ...node,
        id: existing.id,
        type: preferType,
        functions: [...mergedFunctions],
        ...(existing.refId || node.refId ? { refId: existing.refId ?? node.refId } : {}),
        ...(mergedRefIds.length ? { refIds: mergedRefIds } : {}),
        name_zh: existing.curated ? existing.name_zh : (node.name_zh || existing.name_zh),
        name_en: existing.curated ? existing.name_en : (node.name_en || existing.name_en),
        curated: Boolean(existing.curated || node.curated),
        isCuratedPort: Boolean(existing.isCuratedPort || node.isCuratedPort),
        verified: Boolean(existing.verified || node.verified),
        isMajor: Boolean(existing.isMajor || node.isMajor),
        isHub: Boolean(existing.isHub || node.isHub),
        ...(existing.portTier != null || node.portTier != null
          ? { portTier: Math.min(existing.portTier ?? 3, node.portTier ?? 3) }
          : {}),
        marnetVertexId: existing.marnetVertexId ?? node.marnetVertexId,
        snapDistanceKm: existing.snapDistanceKm ?? node.snapDistanceKm,
        aliases: [...new Set([...(existing.aliases ?? []), ...(node.aliases ?? [])])],
        legacyIds: [...new Set([...(existing.legacyIds ?? []), ...(node.legacyIds ?? [])])],
      };
      nodesById.set(merged.id, merged);
      if (mergedFunctions.has('port') && merged.code) {
        portByCode.set(merged.code.toUpperCase(), merged.id);
      }
      if ((merged.type === 'airport' || merged.type === 'hub_airport') && merged.code) {
        airportByCode.set(merged.code.toUpperCase(), merged.id);
      }
      return;
    }

    const refIds = [...new Set(node.refIds ?? (node.refId ? [node.refId] : []))];
    const created = {
      ...node,
      ...(refIds.length ? { refId: node.refId ?? refIds[0], refIds } : {}),
      functions: [...new Set(node.functions ?? [node.type])],
      aliases: [...new Set(node.aliases ?? [])],
      legacyIds: [...new Set(node.legacyIds ?? [])],
    };
    nodesById.set(created.id, created);
    if (created.functions.includes('port') && created.code) {
      portByCode.set(created.code.toUpperCase(), created.id);
    }
    if ((created.type === 'airport' || created.type === 'hub_airport') && created.code) {
      airportByCode.set(created.code.toUpperCase(), created.id);
    }
  }

  // 1. Ingest curated reference anchors (countries, cities, ports, airports) from supply-network-reference
  const INGEST_KINDS = new Set(['country', 'city', 'port', 'airport']);
  const CODE_STANDARD_BY_KIND = {
    country: 'ISO-3166-1',
    city: 'UN/LOCODE',
    port: 'UN/LOCODE',
    airport: 'IATA',
  };

  for (const reference of supplyRef.anchors) {
    if (!INGEST_KINDS.has(reference.kind) || publicNetworkAnchors.has(reference.id)) continue;
    const anchor = { ...reference };
    for (const field of omittedFieldsByAnchor.get(reference.id) ?? []) delete anchor[field];
    const id = anchorToShortId(anchor);
    if (!id) continue;
    const hasStandardCode =
      (anchor.kind === 'country' && anchor.codes?.iso3166_1_alpha2) ||
      ((anchor.kind === 'city' || anchor.kind === 'port') && anchor.codes?.unlocode) ||
      (anchor.kind === 'airport' && anchor.codes?.iata);
    const code = hasStandardCode ? id : null;
    const codeStandard = hasStandardCode ? CODE_STANDARD_BY_KIND[anchor.kind] : 'custom';
    const legacyIds = LEGACY_ID_MAP[id] ?? [];
    const aliases = [...(anchor.aliases ?? []), ...(code ? [code] : []), anchor.id, ...legacyIds];

    const node = {
      id,
      refId: anchor.id,
      refIds: [anchor.id],
      type: anchor.kind,
      functions: [anchor.kind],
      code,
      codeStandard,
      name_zh: anchor.name?.zh,
      name_en: anchor.name?.en ?? anchor.name?.zh ?? id,
      country: anchor.country ?? (anchor.kind === 'country' ? id : ''),
      region: anchor.region ?? null,
      lon: normalizeLon(anchor.lon),
      lat: anchor.lat,
      aliases,
      legacyIds,
      curated: true,
      verified: anchor.basis === 'verified',
    };

    if (node.type === 'port') {
      const snap = snapToMarnet(node.lon, node.lat, 300);
      if (snap) {
        node.marnetVertexId = snap.marnetVertexId;
        node.snapDistanceKm = snap.snapDistanceKm;
      }
      if (isSeaHub(node.code)) {
        node.isHub = true;
      }
      node.isCuratedPort = true;
      node.portTier = computePortTier(node.code, node.isCuratedPort);
      if (node.verified || isSeaHub(node.code)) node.isMajor = true;
    }
    if (node.type === 'airport') {
      if (node.code && MAJOR_AIR_CARGO_HUBS.has(node.code.toUpperCase())) {
        node.isHub = true;
      }
      node.isMajor = true;
    }
    registerNode(node);
  }

  // 2. Canonical chokepoints & airspaces (preserving clean geographic labels, attaching refId + reference aliases)
  for (const cp of chokepointsCfg.passages) {
    const refAnchor = cp.refId ? refAnchorById.get(cp.refId) : null;
    registerNode({
      id: cp.id,
      ...(cp.refId ? { refId: cp.refId, refIds: [cp.refId] } : {}),
      type: 'chokepoint',
      code: cp.id,
      codeStandard: 'custom',
      name_zh: cp.name_zh,
      name_en: cp.name_en,
      region: cp.region,
      lon: cp.lon,
      lat: cp.lat,
      major: Boolean(cp.major),
      marnetPassage: cp.marnetPassage,
      aliases: [...(cp.aliases ?? []), ...(refAnchor?.aliases ?? []), ...(cp.refId ? [cp.refId] : [])],
      curated: true,
    });
  }
  for (const as of chokepointsCfg.airspaces) {
    const refAnchor = as.refId ? refAnchorById.get(as.refId) : null;
    registerNode({
      id: as.id,
      ...(as.refId ? { refId: as.refId, refIds: [as.refId] } : {}),
      type: 'airspace',
      code: as.id,
      codeStandard: 'custom',
      name_zh: as.name_zh,
      name_en: as.name_en,
      region: as.region,
      lon: as.lon,
      lat: as.lat,
      boxes: as.boxes,
      ...(as.firs?.length && { firs: as.firs }),
      ...(as.polygons?.length && { polygons: as.polygons }),
      aliases: [...(as.aliases ?? []), ...(refAnchor?.aliases ?? []), ...(as.refId ? [as.refId] : [])],
      curated: true,
    });
  }

  // 3. Curated rail/land corridor nodes (with UN/LOCODE IDs like DEDUI, KZAAU, AZBAK, GETBS, CNALA, PLMLW, CNMZH, RUZAB)
  for (const rNode of corridorsCfg.nodes) {
    const legacyIds = rNode.legacyIds ?? [];
    registerNode({
      ...rNode,
      aliases: [...(rNode.aliases ?? []), ...(rNode.code ? [rNode.code] : []), ...legacyIds],
      legacyIds,
      curated: true,
    });
  }

  // 4. Ingest global public ports directly under raw 5-char UN/LOCODE IDs
  const legacyCityUmbrellaCodes = new Set(['CNSZX', 'CNCAN']);
  const sourceCodeCorrections = new Map([['EG|Ras Budran', 'EGRAB']]);
  let publicPortsLoaded = 0;
  let publicPortsSnapped = 0;
  for (const feature of portsRaw.features ?? []) {
    if (feature.geometry?.type !== 'Point') continue;
    const [rawLon, lat] = feature.geometry.coordinates ?? [];
    if (!Number.isFinite(rawLon) || !Number.isFinite(lat)) continue;
    const lon = normalizeLon(rawLon);
    const props = feature.properties ?? {};
    const rawLocode = typeof props.port === 'string' ? props.port.trim().toUpperCase() : '';
    const locode = sourceCodeCorrections.get(`${rawLocode}|${props.name ?? ''}`) ?? rawLocode;
    if (!/^[A-Z]{2}[A-Z0-9]{3}$/.test(locode)) continue;
    if (legacyCityUmbrellaCodes.has(locode)) continue;
    publicPortsLoaded++;

    const snap = snapToMarnet(lon, lat, 200);
    if (!snap) continue;
    publicPortsSnapped++;

    const country = locode.slice(0, 2);
    registerNode({
      id: locode,
      type: 'port',
      functions: ['port'],
      code: locode,
      codeStandard: 'UN/LOCODE',
      name_en: props.name || locode,
      country,
      lon: +lon.toFixed(4),
      lat: +lat.toFixed(4),
      aliases: [locode, props.name].filter(Boolean),
      marnetVertexId: snap.marnetVertexId,
      snapDistanceKm: snap.snapDistanceKm,
      isMajor: props.t === 1 || isSeaHub(locode),
      isHub: isSeaHub(locode),
      portTier: computePortTier(locode, false),
      curated: false,
    });
  }

  // 5. Ingest global scheduled airports directly under raw 3-char IATA IDs
  const airportRows = parseCsv(airportsCsv);
  let publicAirportsLoaded = 0;
  for (const row of airportRows) {
    if (row.type !== 'large_airport' && row.type !== 'medium_airport') continue;
    if (row.scheduled_service !== 'yes') continue;
    const iata = (row.iata_code ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(iata)) continue;
    const lat = Number(row.latitude_deg);
    const lon = normalizeLon(Number(row.longitude_deg));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    publicAirportsLoaded++;

    const isHub = MAJOR_AIR_CARGO_HUBS.has(iata);
    registerNode({
      id: iata,
      type: 'airport',
      functions: ['airport'],
      code: iata,
      codeStandard: 'IATA',
      name_en: row.name,
      country: row.iso_country ?? '',
      municipality: row.municipality ?? '',
      airportSize: row.type,
      lon: +lon.toFixed(4),
      lat: +lat.toFixed(4),
      aliases: [iata, row.municipality, row.name].filter(Boolean),
      isMajor: row.type === 'large_airport',
      isHub,
      curated: false,
    });
  }

  // 6. Build curated land/rail corridor edges with Haversine distance (supports optional viaCoords)
  const nodeByRefId = new Map();
  for (const n of nodesById.values()) {
    for (const rid of n.refIds ?? (n.refId ? [n.refId] : [])) {
      if (!nodeByRefId.has(rid)) nodeByRefId.set(rid, n);
    }
  }

  const landEdges = [];
  for (const c of corridorsCfg.corridors) {
    const u = nodesById.get(c.from) ?? nodeByRefId.get(c.from);
    const v = nodesById.get(c.to) ?? nodeByRefId.get(c.to);
    if (!u || !v) {
      throw new Error(`Invalid land corridor ${c.id}: missing ${!u ? c.from : c.to}`);
    }
    const via = Array.isArray(c.viaCoords)
      ? c.viaCoords.map(([lon, lat]) => [normalizeLon(lon), lat])
      : [];
    const poly = [[u.lon, u.lat], ...via, [v.lon, v.lat]];
    let sumKm = 0;
    for (let i = 1; i < poly.length; i++) {
      sumKm += haversineKm(poly[i - 1][0], poly[i - 1][1], poly[i][0], poly[i][1]);
    }
    const distanceKm = +sumKm.toFixed(2);
    landEdges.push({
      id: c.id,
      from: u.id,
      to: v.id,
      mode: c.mode,
      corridor: c.corridor,
      distanceKm,
      ...(via.length ? { coords: poly } : {}),
      bidirectional: c.bidirectional !== false,
    });
  }

  const airnet = buildAirnet(airlineRoutesRaw, nodesById, supplyRef.airFreighterLinks);

  const FALLBACK_ZH_NAMES = {
    CNJID: '建德港',
  };
  const zhNames = supplyRef.zhNames ?? {};

  // Propagate reference anchor aliases (including publicNetworkAnchors) and deprecated->replaced_by IDs
  for (const reference of supplyRef.anchors) {
    if (reference.deprecated && reference.replaced_by) {
      const target = nodeByRefId.get(reference.replaced_by) ?? nodesById.get(shortRefId(reference.replaced_by));
      if (target) {
        const oldShort = shortRefId(reference.id);
        const extraLegacy = [oldShort, reference.id].filter((v) => v && v !== target.id);
        target.legacyIds = [...new Set([...(target.legacyIds ?? []), ...extraLegacy])];
        target.aliases = [...new Set([...(target.aliases ?? []), ...extraLegacy, ...(reference.aliases ?? [])])];
      }
      continue;
    }
    if (publicNetworkAnchors.has(reference.id) && reference.aliases?.length) {
      const target = nodeByRefId.get(reference.id) ?? nodesById.get(anchorToShortId(reference));
      if (target) {
        target.aliases = [...new Set([...(target.aliases ?? []), ...reference.aliases])];
      }
    }
  }

  const nodes = [...nodesById.values()];
  const missingChineseNames = [];
  for (const node of nodes) {
    const zhEntry = zhNames[node.id];
    const zhCandidate = zhEntry?.name || FALLBACK_ZH_NAMES[node.id];
    if (!node.curated && zhCandidate && /\p{Script=Han}/u.test(zhCandidate)) {
      node.name_zh = zhCandidate;
    }
    if (!/\p{Script=Han}/u.test(node.name_zh ?? '')) {
      if (zhCandidate && /\p{Script=Han}/u.test(zhCandidate)) {
        node.name_zh = zhCandidate;
      } else {
        missingChineseNames.push(`${node.id} (${node.name_en})`);
      }
    }
    if (zhEntry?.aliases?.length) {
      node.aliases = [...new Set([...(node.aliases ?? []), ...zhEntry.aliases])];
    }

    if (
      !['country', 'chokepoint', 'airspace', 'sea_area'].includes(node.type) &&
      Number.isFinite(node.lon) &&
      Number.isFinite(node.lat)
    ) {
      const roadSnap = snapToRoadnet(node.lon, node.lat, 90, { checkOverland: true });
      if (roadSnap) {
        node.roadVertexId = roadSnap.vertexId;
        node.roadSnapKm = roadSnap.snapDistanceKm;
      }
    }
  }
  if (missingChineseNames.length) {
    throw new Error(`Missing Chinese node names:\n${missingChineseNames.join('\n')}`);
  }

  const portGroups = {};
  for (const [cityRef, portRefs] of Object.entries(supplyRef.portGroups ?? {})) {
    const cityNode = nodeByRefId.get(cityRef) ?? nodesById.get(cityRef.split(':')[1]);
    if (!cityNode) continue;
    const ports = portRefs
      .map((pr) => (nodeByRefId.get(pr) ?? nodesById.get(pr.split(':')[1]))?.id)
      .filter(Boolean);
    const zh = cityNode.name_zh;
    const en = cityNode.name_en;
    const aliases = [
      `${zh}港`,
      `Port of ${en}`,
      `${en} Port`,
      ...(zh?.endsWith('岛') ? [zh.slice(0, -1), `${zh.slice(0, -1)}港`] : []),
      ...(zhNames[cityNode.id]?.aliases ?? []),
    ];
    portGroups[cityNode.id] = {
      aliases: [...new Set(aliases.filter(Boolean))],
      ports,
    };
  }

  for (const [chokepoint, { insidePorts, outsidePorts }] of Object.entries(transferHubs.chokepoints)) {
    for (const [side, ports] of [['inside', insidePorts], ['outside', outsidePorts]]) {
      for (const port of ports) {
        const node = nodesById.get(shortRefId(port));
        if (node) {
          node.sideOf ??= {};
          node.sideOf[chokepoint] = side;
        }
      }
    }
  }

  const payload = {
    nodes,
    portGroups,
    chokepoints: chokepointsCfg,
    marnet: {
      vertices: marnet.vertices,
      edges: marnet.edges,
    },
    roadnet: {
      vertices: roadnet.vertices,
      edges: roadnet.edges,
    },
    airnet: {
      edges: airnet.edges,
    },
    firs,
    landEdges,
    seaAirTransfers,
  };

  const airlineProvenance = { upstreamCommit, sha256, dataAsOf };
  const payloadJson = JSON.stringify({ ...payload, airlineProvenance });
  const graphVersion = createHash('sha256').update(payloadJson).digest('hex').slice(0, 12);

  const [marnetStat, portsStat, airportsStat, roadsStat, airRoutesStat, firStat] = await Promise.all([
    stat(rawPaths.marnet_searoute),
    stat(rawPaths.ports),
    stat(rawPaths.airports),
    stat(rawPaths.ne_10m_roads),
    stat(rawPaths.airline_routes),
    rawPaths.fir_boundaries ? stat(rawPaths.fir_boundaries).catch(() => null) : Promise.resolve(null),
  ]);

  const airlineRoutesMeta = { ...airlineProvenance, fetchedAt: airRoutesStat.mtime.toISOString() };
  const counts = {
    nodesTotal: nodes.length,
    cities: nodes.filter((n) => n.type === 'city').length,
    ports: nodes.filter((n) => n.functions?.includes('port')).length,
    snappedPorts: nodes.filter((n) => n.functions?.includes('port') && n.marnetVertexId != null).length,
    airports: nodes.filter((n) => n.type === 'airport' || n.type === 'hub_airport').length,
    chokepoints: nodes.filter((n) => n.type === 'chokepoint').length,
    firCount: firs.length,
    marnetVertices: marnet.vertices.length,
    marnetEdges: marnet.edges.length,
    marnetComponents: marnet.componentSizes.slice(0, 5),
    roadnetVertices: roadnet.vertices.length,
    roadnetEdges: roadnet.edges.length,
    roadnetComponents: roadnet.componentSizes.slice(0, 5),
    airnetEdges: airnet.edges.length,
    landEdges: landEdges.length,
    publicPortsLoaded,
    publicPortsSnapped,
    publicAirportsLoaded,
    byStandard: nodes.reduce((acc, n) => {
      const s = n.codeStandard || 'custom';
      acc[s] = (acc[s] || 0) + 1;
      return acc;
    }, {}),
  };

  const manifest = {
    graphVersion,
    builtAt: new Date().toISOString(),
    sources: {
      marnet_searoute: { bytes: marnetStat.size, mtime: marnetStat.mtime.toISOString() },
      ports: { bytes: portsStat.size, mtime: portsStat.mtime.toISOString() },
      airports: { bytes: airportsStat.size, mtime: airportsStat.mtime.toISOString() },
      ne_10m_roads: { bytes: roadsStat.size, mtime: roadsStat.mtime.toISOString() },
      airline_routes: { bytes: airRoutesStat.size, ...airlineRoutesMeta },
      ...(firStat && { fir_boundaries: { bytes: firStat.size, mtime: firStat.mtime.toISOString() } }),
      supply_network_reference: {
        version: supplyRef.manifest?.version ?? null,
        manifestSha256: supplyRef.manifestSha256,
        generatedAt: supplyRef.manifest?.generated_at ?? supplyRef.manifest?.generatedAt ?? null,
        anchors: supplyRef.anchors.length,
        lanes: supplyRef.lanes.length,
      },
    },
    counts,
  };

  await mkdir(COMPILED_DIR, { recursive: true });
  await atomicWriteCompiledFile(join(COMPILED_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await atomicWriteCompiledFile(join(COMPILED_DIR, 'graph.json'), JSON.stringify({ graphVersion, refVersion: supplyRef.manifest?.version ?? null, meta: { airline_routes: airlineRoutesMeta }, ...payload }));

  console.log(`Built graphVersion=${graphVersion}`);
  console.log('Counts:', counts);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
