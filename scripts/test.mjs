import { stripTypeScriptTypes } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const discoveredFramework = resolve(repoRoot, '../../../Coopanion/resources/app/build/cortico');
const framework = resolve(process.env.CORTICO_COMPANION_ROOT ?? discoveredFramework);

// Test the installed framework with a runtime that supports its actual TS syntax.
let executable = process.execPath;
let electronNode = false;
try { stripTypeScriptTypes('class Example { constructor(public value: number) {} }', { mode: 'transform' }); }
catch {
  const candidates = [
    process.env.CORTICO_TEST_NODE,
    resolve(framework, '../../../..', 'Coopanion.exe'),
  ].filter(Boolean);
  executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable) {
    throw new Error('Set CORTICO_TEST_NODE or CORTICO_COMPANION_ROOT to a Node 22/24 runtime with TS transform support');
  }
  electronNode = /\.exe$/i.test(executable) && /Coopanion\.exe$/i.test(executable);
}
const tests = readdirSync('tests').filter((file) => file.endsWith('.test.mjs') &&
  (!process.argv.includes('--core-only') || file === 'core-dispatch.test.mjs')).map((file) => 'tests/' + file);
const result = spawnSync(executable, ['--import', './scripts/register-host.mjs', '--test', ...tests], {
  stdio: 'inherit', windowsHide: true,
  env: { ...process.env, CORTICO_HOME: resolve('.work/test-home'), CORTICO_EXTENSIONS_DIR: resolve('.work/test-extensions'),
    ...(electronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
