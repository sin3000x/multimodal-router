import test from 'node:test';
import assert from 'node:assert/strict';
import { detourChipLabels, withDetourEstimate } from '../public/detour-labels.js';

test('withDetourEstimate appends a note only for an estimated leg', () => {
  const summary = '空运 · 深圳 → 阿姆斯特丹 · 10623.5 km';
  assert.equal(withDetourEstimate(summary, { detourEstimated: true }), `${summary}（含绕行估算，线为示意）`);
  assert.equal(withDetourEstimate(summary, {}), summary);
});

test('detourChipLabels resolves ordered airspaces and falls back to their IDs', () => {
  const nameForId = (id) => id === 'AS_RUSSIA' ? '俄罗斯空域' : undefined;
  assert.deepEqual(detourChipLabels({ detouredAround: ['AS_RUSSIA', 'AS_OTHER'] }, nameForId), [
    '绕开 俄罗斯空域（估算）',
    '绕开 AS_OTHER（估算）',
  ]);
  assert.deepEqual(detourChipLabels({}, nameForId), []);
  assert.deepEqual(detourChipLabels({ detouredAround: [] }, nameForId), []);
});

test('detourChipLabels uses unique leg airspaces for a combined route without route annotations', () => {
  const route = { legs: [{}, { detouredAround: ['AS_RUSSIA'] }, { detouredAround: ['AS_RUSSIA'] }] };
  assert.deepEqual(detourChipLabels(route, () => '俄罗斯空域'), ['绕开 俄罗斯空域（估算）']);
});
