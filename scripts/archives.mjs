import { gunzipSync } from 'node:zlib';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { scanDeliverable } from './scan-deliverables.mjs';
import { packageContract } from './package-contract.mjs';

export function unpackArchive(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }), files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const string = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = [string(345, 155), string(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(string(124, 12).trim() || '0', 8), type = string(156, 1);
    assert.ok(Number.isSafeInteger(size) && size >= 0 && offset + 512 + size <= tar.length, 'Invalid tar entry');
    assert.ok(name.startsWith('package/') && !name.split('/').includes('..') && !name.includes('\\'), 'Unsafe archive path');
    if (type !== '5') {
      assert.ok(type === '0' || type === '', 'Unexpected non-file archive entry: ' + name);
      assert.ok(!files.has(name), 'Duplicate archive entry: ' + name);
      files.set(name.slice(8), tar.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
async function expectedFiles(root, names) {
  const result = [];
  for (const name of names) {
    const path = join(root, name);
    let entries;
    try { entries = await readdir(path, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOTDIR') { result.push(name.replaceAll('\\', '/')); continue; } throw error; }
    for (const entry of entries) {
      assert.ok(!entry.isSymbolicLink(), 'Do not publish links: ' + entry.name);
      result.push(...await expectedFiles(root, [join(name, entry.name)]));
    }
  }
  return result;
}
export async function verifyArchive(directory, archive) {
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  const files = unpackArchive(await readFile(archive));
  const expected = [...new Set(await expectedFiles(directory, [...pkg.files, 'package.json', 'README.md']))].sort();
  assert.deepEqual([...files.keys()].sort(), expected, 'Archive file set differs from declared deliverables');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  for (const [name, bytes] of files) assert.equal(hash(bytes), hash(await readFile(join(directory, name))), 'Archive differs: ' + name);
  const packed = JSON.parse(files.get('package.json').toString('utf8'));
  assert.equal(packed.version, pkg.version);
  const problems = [];
  for (const [name, bytes] of files) if (/\.(?:[cm]?js|ts|json|sse|md|patch)$/.test(name)) problems.push(...scanDeliverable(name, bytes.toString('utf8')));
  assert.deepEqual(problems, [], 'Archived deliverables failed PII/process/import scan');
  return { pkg: packed, files, count: files.size, sha256: hash(await readFile(archive)) };
}
export async function verifyArchives(root) {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  const main = await verifyArchive(root, join(root, pkg.name + '-' + pkg.version + '.tgz'));
  const provider = await verifyArchive(join(root, 'provider-package'), join(root, 'cortico-provider-workbuddy-native-' + pkg.version + '.tgz'));
  assert.equal(provider.pkg.version, pkg.version);
  packageContract(main.pkg, provider.pkg);
  assert.equal(provider.pkg.dependencies?.[pkg.name], pkg.version);
  assert.equal(main.pkg.dependencies?.koffi, '2.14.1');
  for (const file of ['dist/main/dpapi.js', 'dist/main/desktop-import.js']) assert.ok(main.files.has(file), 'Missing ' + file);
  for (const file of ['webui.js', 'webui.css']) assert.deepEqual(provider.files.get('dist/' + file), main.files.get('dist/' + file));
  return [main, provider].map(({ pkg, count, sha256 }) => ({ name: pkg.name, version: pkg.version, files: count, sha256 }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await verifyArchives(resolve('.')), null, 2));
}
