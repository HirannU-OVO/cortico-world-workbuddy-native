import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_DESCRIBE, PROVIDER_DESCRIBE, PROVIDER_META } from '../src/describe.js';
import { scanDeliverable } from './scan-deliverables.mjs';
import { packageContract } from './package-contract.mjs';
import { unpackArchive, verifyArchives } from './archives.mjs';

if (process.argv.includes('--stdin')) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  const problems = scanDeliverable('<stdin>', text);
  if (problems.length) throw new Error(problems.join('\n'));
  console.log('Stdin PII scan passed.');
  process.exit(0);
}

const root = resolve('.');
async function files(directory) {
  const all = [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return all; throw error; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const file = join(directory, entry.name);
    if (entry.isDirectory()) all.push(...await files(file));
    else all.push(file);
  }
  return all;
}
const selected = [];
for (const directory of ['src', 'dist', 'tests', 'scripts', 'docs', 'provider-package']) selected.push(...await files(join(root, directory)));
for (const name of ['package.json', 'package-lock.json', 'describe.json', 'README.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE', '.gitignore']) {
  selected.push(join(root, name));
}
const problems = [];
for (const file of selected) {
  if (!/(?:\.(?:[cm]?js|ts|css|json|sse|md|patch)|LICENSE|\.gitignore)$/.test(file)) continue;
  const text = await readFile(file, 'utf8'), name = relative(root, file).replaceAll('\\', '/');
  problems.push(...scanDeliverable(name, text));
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
for (const file of await files(join(root, 'src'))) {
  const name = relative(join(root, 'src'), file);
  const output = name === join('webui', 'client.js') ? join(root, 'dist/webui.js') :
    name === join('webui', 'style.css') ? join(root, 'dist/webui.css') : join(root, 'dist/main', name);
  if (hash(await readFile(file)) !== hash(await readFile(output))) problems.push(name + ': stale build output');
}
const describe = JSON.parse(await readFile(join(root, 'describe.json'), 'utf8'));
if (JSON.stringify(describe) !== JSON.stringify({ tools: TOOL_DESCRIBE, events: [] })) problems.push('describe.json: stale definition');
const providerDescribe = JSON.parse(await readFile(join(root, 'provider-package/describe.json'), 'utf8'));
if (JSON.stringify(providerDescribe) !== JSON.stringify({ provider: { ...PROVIDER_DESCRIBE, ...PROVIDER_META } })) {
  problems.push('provider-package/describe.json: stale definition');
}
const assets = {};
for (const [kind, directory, js, css] of [['source', 'src/webui', 'client.js', 'style.css'], ['world', 'dist', 'webui.js', 'webui.css'], ['provider', 'provider-package/dist', 'webui.js', 'webui.css']]) {
  assets[kind + '.js'] = await readFile(join(root, directory, js)); assets[kind + '.css'] = await readFile(join(root, directory, css));
}
packageContract(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
  JSON.parse(await readFile(join(root, 'provider-package/package.json'), 'utf8')), assets);
let archivedFiles = 0;
for (const name of (await readdir(root)).filter((name) => name.endsWith('.tgz'))) {
  for (const [file, bytes] of unpackArchive(await readFile(join(root, name)))) {
    archivedFiles++;
    if (/(?:\.(?:[cm]?js|ts|css|json|sse|md|patch)|LICENSE|\.gitignore)$/.test(file)) problems.push(...scanDeliverable(file, bytes.toString('utf8')).map((problem) => name + ': ' + problem));
  }
}
if (process.argv.includes('--archives')) await verifyArchives(root);
if (problems.length) throw new Error(problems.join('\n'));
console.log('Credential/process/import scan, both package contracts and three-copy UI checks passed (' + selected.length + ' files; ' + archivedFiles + ' archived files scanned).');
