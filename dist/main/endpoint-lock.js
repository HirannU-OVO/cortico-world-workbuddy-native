import { readFile, mkdir, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkBuddyError } from './errors.js';

/** Match the installed Hub's revision and write lock; never write its config or deployment choice. */
export async function readHubSnapshot(stateDir) {
  const bytes = [];
  for (const name of ['config.json', '.env']) {
    try { bytes.push(await readFile(join(stateDir, name))); }
    catch (error) { if (error.code === 'ENOENT') bytes.push(Buffer.alloc(0)); else throw new WorkBuddyError('storage'); }
  }
  let entry;
  try { entry = JSON.parse(bytes[0].toString('utf8')); } catch { throw new WorkBuddyError('configuration'); }
  if (!entry || entry.kind !== 'workbuddy-native') throw new WorkBuddyError('configuration');
  const revision = createHash('sha256').update(bytes.map((value) => value.toString('base64')).join(':')).digest('hex');
  return { entry, revision };
}
export async function withEndpointLock(stateDir, revision, operation) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw new WorkBuddyError('configuration');
  const lock = join(dirname(stateDir), '.write-lock');
  try { await mkdir(lock); } catch { throw new WorkBuddyError('configuration'); }
  try {
    const current = await readHubSnapshot(stateDir);
    if (current.revision !== revision) throw new WorkBuddyError('configuration');
    return await operation(current.entry);
  } finally { await rmdir(lock); }
}
