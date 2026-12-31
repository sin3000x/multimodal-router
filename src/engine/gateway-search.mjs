import { haversineKm } from './geo.mjs';
import { appendSegment, assembleRoute } from './via-router.mjs';

const km = (a, b) => haversineKm(a.lon, a.lat, b.lon, b.lat);
const same = (a, b) => a.country === b.country;
const dominates = (a, b) => a.days <= b.days && a.cost <= b.cost && (a.days < b.days || a.cost < b.cost);
const collapse = (ids) => ids.filter((id, i) => !i || id !== ids[i - 1]);

export function createGatewaySearch(graph, config, solve) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const cities = graph.nodes.filter((n) => n.type === 'city');
  function list(key, valid) {
    const ids = config[key];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || !ids.every(valid)) {
      throw new Error('Invalid or duplicate gateway config: ' + key);
    }
    return ids;
  }
  const empty = (ids) => ids === undefined || (Array.isArray(ids) && !ids.length);
  const auto = empty(config.airports) && empty(config.ports);
  if (auto) {
    const major = (type) =>
      graph.nodes.filter((n) => n.isMajor && n.functions?.includes(type)).map((n) => n.id);
    config = { ...config, airports: major('airport'), ports: major('port') };
  }
  const origins = list('originCountries', (id) => cities.some((n) => n.country === id));
  const destinations = list('destinationCountries', (id) => cities.some((n) => n.country === id));
  const airportIds = list('airports', (id) => nodes.get(id)?.functions?.includes('airport'));
  const portIds = list('ports', (id) => nodes.get(id)?.functions?.includes('port'));
  const airports = airportIds.map((id) => nodes.get(id));
  const ports = portIds.map((id) => nodes.get(id));
  const hubs = cities.filter((c) => airports.some((a) => same(c, a) && km(c, a) < 50));
  const railCities = new Set(graph.landEdges.filter((e) => e.mode === 'rail').flatMap((e) => [e.from, e.to]));
  const railEnds = cities.filter((c) => railCities.has(c.id));
  for (const key of [
    'accessKm',
    'deliveryKm',
    'transferKm',
    'coastalKm',
    'distributionKm',
    'maxSegments',
    'maxCandidates',
    'cacheEntries',
  ]) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error('Invalid gateway limit: ' + key);
  }
  if (typeof config.independentPassages !== 'boolean') throw new Error('Invalid independentPassages');
  const cache = new Map();
  function applies(a, b) {
    return (
      a.type === 'city' && b.type === 'city' && origins.includes(a.country) && destinations.includes(b.country)
    );
  }

  function search(from, to, modes, blocked, includeGeometry, params, trace) {
    const stats = {
      segments: 0,
      cacheHits: 0,
      generated: 0,
      loops: 0,
      dominated: 0,
      frontier: 0,
      truncated: false,
    };
    const context = JSON.stringify([[...blocked].sort(), includeGeometry, Object.entries(params ?? {}).sort()]);
    const memo = new Map();
    const buckets = new Map();
    const allowed = (n) => !blocked.has(n.id) && !blocked.has(n.country);
    const loads = ports.filter(allowed);
    const flights = airports.filter(allowed);
    // In auto mode reserve half of a diverse shortlist for country coverage.
    // These distance-equivalent bonuses affect expansion order only, never pricing.
    function shortlist(pool, target, limit, diverse = false) {
      if (!auto) return pool;
      const ranked = pool
        .map((n) => ({
          n,
          score: km(n, target) - (n.isHub ? 3000 : 0) - (n.portTier === 1 ? 1600 : 0) - (n.routeCount ?? 0) * 5,
        }))
        .sort((a, b) => a.score - b.score || a.n.id.localeCompare(b.n.id))
        .map((x) => x.n);
      if (!diverse) return ranked.slice(0, limit);
      const seen = new Set();
      const first = ranked.filter((n) => !seen.has(n.country) && seen.add(n.country));
      return [...new Set([...ranked.slice(0, Math.floor(limit / 2)), ...first, ...ranked])].slice(0, limit);
    }
    const useRoad = modes.has('road');
    const radius = useRoad ? config.deliveryKm : config.accessKm;
    const exits = shortlist(
      loads.filter((d) => km(d, to) <= radius),
      to,
      24,
      true,
    );
    const seaEnds = shortlist(exits, to, 10);
    const entry = (pool) =>
      shortlist(
        pool.filter((n) => km(n, from) <= config.accessKm),
        from,
        5,
      );
    const nearAir = shortlist(
      flights.filter((n) => km(n, to) <= radius),
      to,
      24,
      true,
    );
    const transfers = shortlist(
      flights.filter((n) => !auto || km(n, to) <= config.transferKm + config.deliveryKm),
      to,
      12,
      true,
    );
    const airEnds = useRoad && modes.has('sea') ? [...new Set([...nearAir, ...transfers])] : nearAir;
    const distribution = shortlist(
      hubs.filter((h) => allowed(h) && km(h, to) <= config.distributionKm),
      to,
      12,
    );
    stats.pool = { airports: airports.length, ports: ports.length, source: auto ? 'isMajor' : 'list' };
    function segment(a, b, mode) {
      if (stats.truncated || !allowed(a) || !allowed(b)) return [];
      if (a.id === b.id) return mode === 'road' ? [null] : [];
      const key = [mode, a.id, b.id].join('/');
      if (memo.has(key)) return memo.get(key);
      if (memo.size >= config.maxSegments) {
        stats.truncated = true;
        return [];
      }
      const cacheKey = key + context;
      let options = cache.get(cacheKey);
      if (options) {
        stats.cacheHits++;
        cache.delete(cacheKey);
      } else {
        stats.segments++;
        const routes = solve({
          params,
          from: a,
          to: b,
          modes: [mode],
          avoid: [...blocked],
          includeGeometry,
          maxRoutes: 24,
        }).routes;
        options = routes.filter(
          (r) =>
            r.legs[0]?.from === a.id &&
            r.legs.at(-1)?.to === b.id &&
            r.legs.some((l) => l.mode === mode) &&
            (mode === 'rail' || r.legs.every((l) => l.mode === mode)) &&
            !r.nodeSequence.some((id) => blocked.has(id)) &&
            !r.chokepoints.some((cp) => blocked.has(cp.id)),
        );
        // Only prune identical physical paths. Different visited nodes affect later loop checks.
        options = options.filter(
          (r) =>
            !options.some(
              (q) =>
                q !== r &&
                q.nodeSequence.join('|') === r.nodeSequence.join('|') &&
                q.metrics.transitDays <= r.metrics.transitDays &&
                q.metrics.costIndex <= r.metrics.costIndex &&
                (q.metrics.transitDays < r.metrics.transitDays || q.metrics.costIndex < r.metrics.costIndex),
            ),
        );
      }
      cache.set(cacheKey, options);
      if (cache.size > config.cacheEntries) cache.delete(cache.keys().next().value);
      memo.set(key, options);
      return options;
    }

    function evaluate(chain, steps) {
      if (stats.truncated) return;
      const groups = [];
      for (const [a, b, m] of steps) {
        const options = segment(a, b, m);
        if (!options.length) return;
        if (options[0]) groups.push(options);
      }
      const path = collapse([from.id, ...steps.map((s) => s[1].id)]);
      function expand(i, option) {
        if (stats.truncated) return;
        if (i < groups.length) {
          for (const r of groups[i]) {
            expand(i + 1, appendSegment(option, r, r.legs[0].from, r.legs.at(-1).to));
          }
          return;
        }
        if (stats.generated >= config.maxCandidates) {
          stats.truncated = true;
          return;
        }
        stats.generated++;
        const seq = collapse(option.routes.flatMap((r) => r.nodeSequence));
        const physical = seq.filter((id) => !id.startsWith('AS_') && !id.startsWith('CP_'));
        // Compare at the same precision as the public metrics.
        const entry = {
          chain,
          path,
          seq,
          option,
          days: +option.days.toFixed(1),
          cost: +option.cost.toFixed(2),
        };
        if (new Set(physical).size !== physical.length) {
          stats.loops++;
          trace?.('loop', entry);
          return;
        }
        const front = buckets.get(chain) ?? [];
        if (
          front.some(
            (x) =>
              dominates(x, entry) ||
              (x.seq.join('|') === seq.join('|') && x.days === entry.days && x.cost === entry.cost),
          )
        ) {
          stats.dominated++;
          trace?.(front.some((x) => dominates(x, entry)) ? 'pruned' : 'duplicate', entry);
          return;
        }
        const kept = front.filter((x) => {
          if (!dominates(entry, x)) return true;
          stats.dominated++;
          trace?.('pruned', x);
          return false;
        });
        kept.push(entry);
        buckets.set(chain, kept);
      }
      expand(0, null);
    }

    function deliver(chain, prefix, last) {
      evaluate(chain, [...prefix, [last, to, 'road']]);
      if (chain !== 'sea' || !useRoad) return;
      for (const hub of distribution) {
        if (
          hub.id !== last.id &&
          hub.id !== to.id &&
          km(hub, to) <= config.distributionKm &&
          km(last, hub) <= config.deliveryKm
        ) {
          evaluate(chain, [...prefix, [last, hub, 'road'], [hub, to, 'road']]);
        }
      }
    }
    // One primary trunk, optionally a second trunk and a same-country coastal feeder.
    const transferPorts = new Map();
    const feeders = new Map();
    function connect(mode, prefix, arrival) {
      if (!useRoad || !modes.has('sea')) return;
      if (!transferPorts.has(arrival)) {
        const nearby = loads.filter((p) => same(arrival, p) && km(arrival, p) <= config.transferKm);
        transferPorts.set(arrival, shortlist(nearby, arrival, 5));
      }
      for (const p of transferPorts.get(arrival)) {
        if (stats.truncated) return;
        if (!segment(arrival, p, 'road').length) continue;
        const link = [...prefix, [arrival, p, 'road']];
        if (!feeders.has(p)) {
          const nearby = loads.filter((q) => q !== p && same(p, q) && km(p, q) <= config.coastalKm);
          feeders.set(p, [p, ...shortlist(nearby, p, 1)]);
        }
        for (const q of feeders.get(p)) {
          if (p !== q && !segment(p, q, 'sea').length) continue;
          const coastal = p === q ? link : [...link, [p, q, 'sea']];
          for (const d of seaEnds) {
            if (stats.truncated) return;
            if (!same(q, d)) deliver(mode + '-sea', [...coastal, [q, d, 'sea']], d);
          }
        }
      }
    }
    for (const [mode, entries, ends] of [
      ['sea', entry(loads), exits],
      ['air', entry(flights), airEnds],
    ]) {
      if (!modes.has(mode)) continue;
      for (const a of entries) {
        if (stats.truncated) break;
        if (!segment(from, a, 'road').length) continue;
        for (const b of ends) {
          if (stats.truncated) break;
          if (a === b) continue;
          const prefix = [
            [from, a, 'road'],
            [a, b, mode],
          ];
          if (km(b, to) <= (useRoad ? config.deliveryKm : config.accessKm)) deliver(mode, prefix, b);
          if (
            mode === 'air' &&
            transfers.includes(b) &&
            useRoad &&
            modes.has('sea') &&
            segment(from, a, 'road').length &&
            segment(a, b, mode).length
          )
            connect(mode, prefix, b);
        }
      }
    }
    if (useRoad && modes.has('rail') && modes.has('sea')) {
      for (const station of cities) {
        if (!same(from, station) || km(from, station) > config.accessKm) continue;
        for (const end of railEnds) {
          if (stats.truncated) break;
          if (auto && km(end, to) > config.transferKm + config.deliveryKm) continue;
          if (!loads.some((p) => same(p, end) && km(p, end) <= config.transferKm)) continue;
          if (segment(from, station, 'road').length && segment(station, end, 'rail').length)
            connect(
              'rail',
              [
                [from, station, 'road'],
                [station, end, 'rail'],
              ],
              end,
            );
        }
      }
    }
    const byChain = {};
    for (const [chain, front] of buckets) {
      stats.frontier += front.length;
      byChain[chain] = front
        .sort((a, b) => a.days - b.days || a.cost - b.cost)
        .map((entry) => {
          trace?.('frontier', entry);
          const { option, path } = entry;
          const { segments, waypoints, ...r } = assembleRoute(
            option,
            path.map((id) => nodes.get(id)),
          );
          const trunks = option.routes.filter((x) => x.mode !== 'road');
          return {
            ...r,
            mode: chain.split('-')[0],
            gatewayChain: chain,
            gatewayPath: path,
            originGateway: trunks[0].originGateway,
            destGateway: trunks.at(-1).destGateway,
            likelihood: 'alternative',
          };
        });
    }
    return { byChain, stats };
  }
  return { applies, search, airportIds, portIds, source: auto ? 'isMajor' : 'list' };
}
