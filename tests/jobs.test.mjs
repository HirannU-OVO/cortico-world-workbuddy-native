import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JOB_KEYS,
  JOB_BACKOFF_MS,
  IDLE_HEARTBEAT_MS,
  READONLY_HEARTBEAT_MS,
  normalizeJobOptions,
} from '../src/jobs.js';
import { invokeRuntime } from '../src/world.js';
import { setup, jsonResponse } from './helpers.mjs';

test('normalizeJobOptions handles all 5 keys, defaults false, and maps legacy autoDailyClaims', () => {
  assert.deepEqual(JOB_KEYS, ['readOnly', 'autoCheckin', 'growthActivity', 'growthRedeem', 'autoBenefits']);
  assert.deepEqual(normalizeJobOptions(), {
    readOnly: false,
    autoCheckin: false,
    growthActivity: false,
    growthRedeem: false,
    autoBenefits: false,
  });
  assert.deepEqual(normalizeJobOptions({ autoDailyClaims: true, autoBenefits: true }), {
    readOnly: false,
    autoCheckin: false,
    growthActivity: false,
    growthRedeem: true,
    autoBenefits: true,
  });
  assert.equal(normalizeJobOptions({ autoDailyClaims: true, growthRedeem: false }).growthRedeem, false);
});

test('backoff ladder widens across consecutive write failures, resets on progress, and idles at 30m once daydone', async (t) => {
  const env = await setup(t);
  env.runtime.jobs.configure({ options: { jobs: { autoCheckin: true } } });

  const delays = [];
  for (let i = 0; i < 7; i++) {
    delays.push(env.runtime.jobs.computeNextDelay({ writeFailures: 1, hasPendingWriteTasks: true, allWriteTasksDone: false }));
  }
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 1_800_000]);
  assert.deepEqual([...JOB_BACKOFF_MS], [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000]);

  assert.equal(env.runtime.jobs.computeNextDelay({ progressed: true, hasPendingWriteTasks: true, allWriteTasksDone: false }), 30_000);
  assert.equal(env.runtime.jobs.writeFailures, 0);

  assert.equal(env.runtime.jobs.computeNextDelay({ hasPendingWriteTasks: false, allWriteTasksDone: true }), IDLE_HEARTBEAT_MS);
  assert.equal(env.runtime.jobs.computeNextDelay({ writeFailures: 1, hasPendingWriteTasks: true, allWriteTasksDone: false }), 30_000);

  env.runtime.jobs.configure({ options: { jobs: { readOnly: true, autoCheckin: true } } });
  assert.equal(env.runtime.jobs.computeNextDelay({ hasPendingWriteTasks: false, allWriteTasksDone: true }), READONLY_HEARTBEAT_MS);
});

test('snapshot and invokeRuntime auto-apply options.jobs changes without manual restart', async (t) => {
  const env = await setup(t, async () => jsonResponse({ code: 0, data: { active: true, today_checked_in: true } }));
  assert.equal(env.runtime.jobs.enabled, false);
  env.setEntry({
    ...env.entry(),
    options: { ...env.entry().options, jobs: { autoCheckin: true, autoBenefits: true } },
  });
  const snap = env.runtime.snapshot(env.entry());
  assert.equal(snap.jobs.enabled, true);
  assert.equal(snap.jobs.options.autoCheckin, true);
  assert.equal(snap.jobs.options.autoBenefits, true);

  env.setEntry({
    ...env.entry(),
    options: { ...env.entry().options, jobs: { readOnly: false, autoCheckin: false, growthActivity: false, growthRedeem: false, autoBenefits: false } },
  });
  const after = await invokeRuntime(env.runtime, 'snapshot');
  assert.equal(after.jobs.enabled, false);
});
