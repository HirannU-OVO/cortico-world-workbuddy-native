import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { resolve, join } from 'node:path';
import { verifyArchives } from './archives.mjs';

const root = resolve('.'), cli = process.env.npm_execpath;
if (!cli) throw new Error('Run using npm run release:local');
const run = (args, cwd = root, env = process.env, exec = process.execPath) => {
  const result = spawnSync(exec, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  if (result.error || result.status !== 0) throw new Error((result.stderr ?? '') + (result.stdout ?? '') + (result.error?.message ?? ''));
  return result.stdout;
};
let smokeExec = process.execPath;
let smokeElectron = false;
try { stripTypeScriptTypes('class Example { constructor(public value: number) {} }', { mode: 'transform' }); }
catch {
  const framework = resolve(process.env.CORTICO_COMPANION_ROOT ?? resolve(root, '../../../Coopanion/resources/app/build/cortico'));
  smokeExec = [process.env.CORTICO_TEST_NODE, resolve(framework, '../../../..', 'Coopanion.exe')].filter(Boolean).find((p) => existsSync(p));
  if (!smokeExec) throw new Error('Set CORTICO_TEST_NODE or CORTICO_COMPANION_ROOT to a runtime with TS transform support');
  smokeElectron = /Coopanion\.exe$/i.test(smokeExec);
}
run(['scripts/build.mjs']);
run(['scripts/check-pii.mjs']);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const cache = join(root, '.work/npm-cache');
for (const cwd of [root, join(root, 'provider-package')]) {
  run([cli, 'pack', '--json', '--ignore-scripts', '--offline', '--cache', cache, '--pack-destination', root], cwd);
}
const results = await verifyArchives(root);
await mkdir(join(root, '.work'), { recursive: true });
const install = await mkdtemp(join(root, '.work/installed-' + pkg.version + '-'));
await writeFile(join(install, 'package.json'), JSON.stringify({ name: 'fixture-isolated-release', private: true, type: 'module' }));
run([cli, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', cache,
  ...results.map((row) => join(root, row.name + '-' + row.version + '.tgz'))], install);
console.log(run(['--import', './scripts/register-host.mjs', 'scripts/package-smoke.mjs', install], root,
  { ...process.env, CORTICO_HOME: join(install, 'home'), CORTICO_EXTENSIONS_DIR: join(install, 'extensions'),
    ...(smokeElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, smokeExec).trim());
await writeFile(join(root, '.work/release-verification.json'), JSON.stringify({ archives: results, isolatedInstall: install }, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
