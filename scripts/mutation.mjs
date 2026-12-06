import { spawnSync } from 'node:child_process';

// Removing the Provider compatibility normalization must fail against unchanged Core dispatch.
const run = spawnSync(process.execPath, ['scripts/test.mjs', '--core-only'], {
  encoding: 'utf8', windowsHide: true,
  env: { ...process.env, NATIVE_TOOL_ARGS_MUTATION: '1' },
});
const output = (run.stdout ?? '') + (run.stderr ?? '');
if (run.error) throw run.error;
if (run.status === 0 || !output.includes('schema-normalization-required')) {
  throw new Error('Mutation test did not fail at the expected normalization assertion:\n' + output.slice(-6000));
}
console.log('Mutation rejected: removing Provider normalization fails ordinary/eager dispatch against the unchanged host parser.');
