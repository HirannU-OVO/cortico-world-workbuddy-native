import { readdir, readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { TOOL_DESCRIBE, PROVIDER_DESCRIBE, PROVIDER_META } from '../src/describe.js';
import { packageContract } from './package-contract.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const source = join(root, 'src');
const target = join(root, 'dist', 'main');
packageContract(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
  JSON.parse(await readFile(join(root, 'provider-package/package.json'), 'utf8')));
async function files(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await files(file));
    else result.push(file);
  }
  return result;
}
// PLAN-v3 §1.2: copy native ESM without a bundler; index and provider share runtime.js physically.
const provenance = JSON.parse(await readFile(join(source, 'vendor/provenance.json'), 'utf8'));
for (const port of provenance.ports) {
  const hash = createHash('sha256').update(await readFile(join(root, port.file))).digest('hex');
  if (hash !== port.sha256) throw new Error('Update provenance after an intentional vendor edit: ' + port.file);
}
let copied = 0;
for (const file of await files(source)) {
  const rel = relative(source, file);
  if (rel.startsWith('webui')) continue;
  const out = join(target, rel);
  await mkdir(resolve(out, '..'), { recursive: true });
  await copyFile(file, out);
  copied++;
}
await mkdir(join(root, 'dist'), { recursive: true });
await copyFile(join(source, 'webui/client.js'), join(root, 'dist/webui.js'));
await copyFile(join(source, 'webui/style.css'), join(root, 'dist/webui.css'));
await mkdir(join(root, 'provider-package/dist'), { recursive: true });
for (const name of ['webui.js', 'webui.css']) {
  await copyFile(join(root, 'dist', name), join(root, 'provider-package/dist', name));
}
await copyFile(join(root, 'LICENSE'), join(root, 'provider-package/LICENSE'));
await copyFile(join(root, 'CHANGELOG.md'), join(root, 'provider-package/CHANGELOG.md'));
await writeFile(join(root, 'describe.json'), JSON.stringify({ tools: TOOL_DESCRIBE, events: [] }, null, 2) + '\n');
await writeFile(join(root, 'provider-package/describe.json'), JSON.stringify({ provider: { ...PROVIDER_DESCRIBE, ...PROVIDER_META } }, null, 2) + '\n');
console.log('Built ' + copied + ' native ESM files, shared runtime, two-page client and describe.json.');
