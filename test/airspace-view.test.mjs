import test from 'node:test';
import assert from 'node:assert/strict';
import { airspaceStates } from '../public/airspace-view.js';

test('airspaceStates gives avoidance priority and only uses the selected route', () => {
  const route = {
    legs: [
      { mode: 'air', passages: ['AS_RUSSIA', 'AS_EUROPE', 'CP_SUEZ'] },
      { mode: 'sea', passages: ['AS_UNRELATED', 'CP_PANAMA'] },
    ],
    waypoints: [
      { id: 'AS_RUSSIA', type: 'airspace' },
      { id: 'AS_GULF', type: 'airspace' },
      { id: 'CP_SUEZ', type: 'chokepoint' },
    ],
  };
  assert.deepEqual(airspaceStates(['AS_RUSSIA', 'AS_OTHER', 'CP_PANAMA'], route), new Map([
    ['AS_RUSSIA', 'avoided'],
    ['AS_OTHER', 'avoided'],
    ['AS_EUROPE', 'crossed'],
    ['AS_GULF', 'crossed'],
  ]));
});

test('airspaceStates returns only avoided airspaces without a route', () => {
  assert.deepEqual(airspaceStates(new Set(['AS_RUSSIA', 'CP_PANAMA']), null),
    new Map([['AS_RUSSIA', 'avoided']]));
});

test('airspaceStates accepts typed waypoints and a custom airspace predicate', () => {
  const route = { waypoints: [{ id: 'FIR_A', type: 'airspace' }] };
  assert.deepEqual(airspaceStates([], route), new Map([['FIR_A', 'crossed']]));
  assert.deepEqual(airspaceStates(['FIR_A'], route), new Map([['FIR_A', 'avoided']]));
  assert.deepEqual(airspaceStates(['AS_RUSSIA', 'FIR_B'], route, (id) => id.startsWith('FIR_')),
    new Map([['FIR_B', 'avoided'], ['FIR_A', 'crossed']]));
});
