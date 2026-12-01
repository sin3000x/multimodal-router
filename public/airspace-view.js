export function airspaceStates(
  avoidIds,
  route,
  isAirspace = (id) => /^AS_/.test(id) ||
    route?.waypoints?.some((wp) => wp.id === id && wp.type === 'airspace'),
) {
  const states = new Map();
  for (const id of avoidIds ?? []) {
    if (isAirspace(id)) states.set(id, 'avoided');
  }
  for (const leg of route?.legs ?? []) {
    if (leg.mode !== 'air') continue;
    for (const id of leg.passages ?? []) {
      if (isAirspace(id) && !states.has(id)) states.set(id, 'crossed');
    }
  }
  for (const { id } of route?.waypoints ?? []) {
    if (isAirspace(id) && !states.has(id)) states.set(id, 'crossed');
  }
  return states;
}
