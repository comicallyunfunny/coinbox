import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPostSpeedFilterGraph,
  computeVideoDimensions,
  detectGridBotClicks,
  formatAspectRatio,
  normalizeReplayTrace,
  REPLAY_OP,
  resolveReplayPlaybackOptions,
} from '../packages/replays/reconstructor.mjs';

test('generic replay helpers normalize dynamic target tables & compute dimensions', () => {
  const trace = {
    init: { rver: 1, seed: 99, vw: 1280, vh: 720, targets: ['other', 'start-btn'], scenes: ['title', 'level1'] },
    chunks: [
      { seq: 0, t0: 0, ops: [[0, REPLAY_OP.CL, 320, 240, 1], [500, REPLAY_OP.SC, 1, 0, 99, 0]] },
      { seq: 2, t0: 1000, ops: [[0, REPLAY_OP.CL, 350, 260, 1]] },
    ],
  };
  const norm = normalizeReplayTrace(trace);
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.targets, ['other', 'start-btn']);
  assert.equal(norm.ops.length, 3);
  assert.ok(norm.warnings.some((w) => w.includes('Missing replay chunk seqs')));

  assert.equal(formatAspectRatio(1280, 720), '16:9');
  assert.deepEqual(computeVideoDimensions(1920, 1080, 1280, 960), { width: 1280, height: 720 });
  assert.equal(resolveReplayPlaybackOptions({ speed: 2 }).speed, 2);

  const fg = buildPostSpeedFilterGraph({ totalDurationSec: 20, speed: 1, idleSpeed: 8, idleSegments: [{ startSec: 4, endSec: 12 }] });
  assert.equal(fg.idleSegmentCount, 1);
  assert.ok(fg.filterComplex.includes('concat=n=3'));

  const grid = [];
  for (const x of [100, 200, 300]) {
    for (const y of [100, 200, 300]) grid.push({ type: 'click', x, y });
  }
  assert.equal(detectGridBotClicks(grid), true);
  assert.equal(detectGridBotClicks([{ type: 'click', x: 10, y: 10 }]), false);
});
