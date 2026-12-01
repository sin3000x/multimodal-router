import test from 'node:test';
import assert from 'node:assert/strict';
import { offsetPolyline, ringsLabelPoint, segmentsInsideRings } from '../public/map-geometry.js';

test('offsetPolyline uses the screen left normal and averages directions at corners', () => {
  // With y increasing down the screen, left of east is up (negative y).
  const horizontal = [[0, 0], [5, 0], [10, 0]];
  assert.deepEqual(offsetPolyline(horizontal, 4), [[0, -4], [5, -4], [10, -4]]);
  assert.deepEqual(offsetPolyline(horizontal, -4), [[0, 4], [5, 4], [10, 4]]);

  const corner = offsetPolyline([[0, 0], [5, 0], [5, 5]], 4);
  assert.ok(Math.abs(corner[1][0] - 5 - Math.SQRT1_2 * 4) < 1e-10);
  assert.ok(Math.abs(corner[1][1] + Math.SQRT1_2 * 4) < 1e-10);
});

test('offsetPolyline preserves length and finite coordinates for short and repeated points', () => {
  for (const points of [[], [[0, 0]], [[0, 0], [0, 0]], [[0, 0], [2, 0]], [[0, 0], [2, 0], [2, 0], [2, 3]]]) {
    const shifted = offsetPolyline(points, 4);
    assert.equal(shifted.length, points.length);
    assert.ok(shifted.flat().every(Number.isFinite));
  }
  assert.deepEqual(offsetPolyline([[2, 3], [2, 3]], 4), [[2, 3], [2, 3]]);
  const corner = offsetPolyline([[0, 0], [2, 0], [2, 0], [2, 3]], 4);
  assert.deepEqual(corner[1], corner[2]);
});

function rectangle(minMx, maxMx, minMy, maxMy) {
  return {
    points: [[minMx, minMy], [maxMx, minMy], [maxMx, maxMy], [minMx, maxMy]],
    minMx, maxMx, minMy, maxMy,
  };
}

const square = rectangle(0.3, 0.6, 0.3, 0.6);

test('ringsLabelPoint uses the center of the largest bounding box', () => {
  const wide = rectangle(0, 0.75, 0, 0.125);
  const largest = rectangle(0.75, 1.25, 0.25, 0.75);
  assert.deepEqual(ringsLabelPoint([wide, largest, square]), [1, 0.5]);
});

test('ringsLabelPoint returns null for no rings', () => {
  assert.equal(ringsLabelPoint([]), null);
});

function near(point, expected) {
  assert.ok(point.every((value, axis) => Math.abs(value - expected[axis]) < 1e-3),
    `expected ${point} to be on the boundary near ${expected}`);
}

test('segmentsInsideRings finds crossings between sampled vertices and clips their boundaries', () => {
  for (const points of [
    [[0.1, 0.4], [0.8, 0.4]],
    [[0.1, 0.4], [0.45, 0.4], [0.8, 0.4]],
  ]) {
    const segments = segmentsInsideRings(points, [square]);
    assert.equal(segments.length, 1);
    near(segments[0][0], [0.3, 0.4]);
    near(segments[0].at(-1), [0.6, 0.4]);
  }
});

test('segmentsInsideRings keeps a fully inside path and omits a fully outside path', () => {
  const inside = [[0.4, 0.4], [0.45, 0.5], [0.55, 0.55]];
  assert.deepEqual(segmentsInsideRings(inside, [square]), [inside]);
  assert.deepEqual(segmentsInsideRings([[0.1, 0.2], [0.8, 0.2]], [square]), []);
});

test('segmentsInsideRings separates repeated crossings and merges overlapping rings', () => {
  const [out, back] = segmentsInsideRings([[0.1, 0.4], [0.8, 0.4], [0.1, 0.4]], [square]);
  assert.ok(out && back);
  near(out[0], [0.3, 0.4]);
  near(out.at(-1), [0.6, 0.4]);
  near(back[0], [0.6, 0.4]);
  near(back.at(-1), [0.3, 0.4]);
  const overlap = rectangle(0.5, 0.7, 0.3, 0.6);
  const merged = segmentsInsideRings([[0.1, 0.4], [0.8, 0.4]], [square, overlap]);
  assert.equal(merged.length, 1);
  near(merged[0][0], [0.3, 0.4]);
  near(merged[0].at(-1), [0.7, 0.4]);
});

test('segmentsInsideRings clips unwrapped world copies without folding the result across the date line', () => {
  const east = rectangle(0.02, 0.08, 0.3, 0.6);
  const west = rectangle(0.92, 0.98, 0.3, 0.6);
  for (const [points, ring, entry, exit] of [
    [[[0.97, 0.4], [1.04, 0.4], [1.11, 0.4]], east, 1.02, 1.08],
    [[[0.03, 0.4], [-0.04, 0.4], [-0.11, 0.4]], west, -0.02, -0.08],
    [[[0.02, 0.4], [0.07, 0.4]], rectangle(0.97, 1.05, 0.3, 0.6), 0.02, 0.05],
  ]) {
    const segments = segmentsInsideRings(points, [ring]);
    assert.equal(segments.length, 1);
    near(segments[0][0], [entry, 0.4]);
    near(segments[0].at(-1), [exit, 0.4]);
  }
});
