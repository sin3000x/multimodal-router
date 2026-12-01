export function withDetourEstimate(summary, leg) {
  return leg.detourEstimated ? `${summary}（含绕行估算，线为示意）` : summary;
}

export function detourChipLabels(route, nameForId) {
  const ids = route.detouredAround ?? route.legs?.flatMap((leg) => leg.detouredAround ?? []) ?? [];
  return [...new Set(ids)].map((id) => `绕开 ${nameForId(id) || id}（估算）`);
}
