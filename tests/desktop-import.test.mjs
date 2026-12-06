import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readdir, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  readDesktopSession,
  readDshVaultSession,
  importDesktopSession,
  discoverDesktopCandidates,
  importAllDesktopCandidates,
  syncDesktopCredentials,
} from '../src/desktop-import.js';
import { deriveAtRestKeyId, fieldAad } from '../src/at-rest.js';
import { AccountStore } from '../src/accounts.js';
import { fakeNative } from './helpers.mjs';

function sealDesktopField(plaintext, key, suite = 1) {
  const keyId = deriveAtRestKeyId(key);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(fieldAad(keyId, suite));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    $wbEncrypted: 1,
    envelope: Buffer.from(
      JSON.stringify({
        suite,
        keyId,
        nonce: nonce.toString('base64'),
        authTag: authTag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      }),
      'utf8',
    ).toString('base64'),
  };
}

test('explicit desktop import reads one live CodeBuddy session and writes only the local encrypted vault', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-desktop-import-'));
  const state = join(root, 'state'), auth = join(root, 'auth');
  await mkdir(auth);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(auth, 'workbuddy-desktop-ai.info'), JSON.stringify({
    auth: { accessToken: 'fixture-import-access', refreshToken: 'fixture-import-refresh',
      domain: 'codebuddy.cn', expiresAt: 1_900_000_000 },
    identity: { uid: 'fixture-import-uid' },
  }));
  await writeFile(join(auth, 'workbuddy-desktop-ai.20260101.info'), JSON.stringify({}));
  const imported = await readDesktopSession({ roots: [auth] });
  assert.equal(imported.credential.accessToken, 'fixture-import-access');
  const accounts = new AccountStore(state);
  await accounts.open();
  const row = await accounts.save(imported.credential, 'fixture account');
  const files = await readdir(join(state, 'credentials'));
  assert.deepEqual(files, [row.id + '.bin']);
  const ciphertext = await readFile(join(state, 'credentials', files[0]));
  assert.ok(!ciphertext.includes(Buffer.from('fixture-import-access')));
  assert.ok(!ciphertext.includes(Buffer.from('fixture-import-refresh')));
  assert.ok(!(await readFile(join(state, 'accounts.json'))).includes(Buffer.from('fixture-import-uid')));
  assert.equal((await readdir(auth)).length, 2);
});

test('encrypted desktop-only fields are rejected without exposing their contents', async () => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-encrypted-import-'));
  try {
    await mkdir(join(root, 'auth'));
    await writeFile(join(root, 'auth', 'workbuddy-desktop.info'), JSON.stringify({
      auth: { accessToken: { $wbEncrypted: 1, envelope: 'fixture-envelope' }, refreshToken: 'fixture-refresh' },
    }));
    await assert.rejects(readDesktopSession({ roots: [join(root, 'auth')] }), (error) => {
      assert.equal(error.message, '找到的桌面登录文件使用应用专属加密；当前无法安全导入。');
      assert.ok(!error.message.includes('fixture-'));
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('DSH vault is preferred as an import source and yields a plaintext credential', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-dsh-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'workbuddy-vault', 'cn');
  await mkdir(vault, { recursive: true });
  await writeFile(join(vault, 'fixtureaccountid.json'), JSON.stringify({
    version: 1,
    accountId: 'fixtureaccountid',
    auth: { accessToken: 'fixture-vault-access', refreshToken: 'fixture-vault-refresh',
      expiresAt: 1_900_000_000, refreshExpiresAt: 1_910_000_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'fixture-vault-uid', uin: '10001' },
  }));
  const read = await readDshVaultSession({ roots: [join(root, 'workbuddy-vault')] });
  assert.equal(read.kind, 'dsh-vault');
  assert.equal(read.region, 'cn');
  assert.equal(read.credential.accessToken, 'fixture-vault-access');
  assert.equal(read.credential.uid, 'fixture-vault-uid');
  assert.equal(read.credential.expiresAtMs, 1_900_000_000_000);
});

test('DSH vault entries that are still encrypted envelopes are skipped, not misread', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-dsh-enc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'workbuddy-vault', 'cn');
  await mkdir(vault, { recursive: true });
  await writeFile(join(vault, 'a.json'), JSON.stringify({
    auth: { accessToken: { $wbEncrypted: 1, envelope: 'fixture-envelope' }, refreshToken: 'fixture-refresh-enc', domain: 'www.workbuddy.cn' },
    account: { uid: 'fixture-uid' },
  }));
  const read = await readDshVaultSession({ roots: [join(root, 'workbuddy-vault')] });
  assert.equal(read, null);
});

test('DSH vault is tried before the desktop file, and a vault hit avoids the encrypted-file refusal', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-dsh-first-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'workbuddy-vault', 'cn'), auth = join(root, 'auth');
  await mkdir(vault, { recursive: true });
  await mkdir(auth);
  await writeFile(join(vault, 'a.json'), JSON.stringify({
    auth: { accessToken: 'fixture-good-access', refreshToken: 'fixture-good-refresh',
      expiresAt: 1_900_000_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'fixture-good-uid' },
  }));
  // 桌面文件是加密形态；若顺序错了会抛 WORKBUDDY_DESKTOP_ENCRYPTED
  await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: { $wbEncrypted: 1, envelope: 'fixture-envelope' }, refreshToken: 'fixture-refresh-enc' },
  }));
  const accounts = new AccountStore(join(root, 'state'));
  await accounts.open();
  const candidates = await discoverDesktopCandidates({ region: 'cn', dsh: { roots: [join(root, 'workbuddy-vault')] }, desktop: { roots: [auth] } });
  assert.equal(candidates[0].kind, 'dsh-vault');
  const result = await importDesktopSession(accounts, null, { candidate: candidates[0], region: 'cn' });
  assert.equal(result.source, 'dsh-vault');
  assert.equal(result.region, 'cn');
});

test('global region is used when cn has no usable entry', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-dsh-global-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'workbuddy-vault');
  await mkdir(join(vault, 'global'), { recursive: true });
  await writeFile(join(vault, 'global', 'g.json'), JSON.stringify({
    auth: { accessToken: 'fixture-global-access', refreshToken: 'fixture-global-refresh',
      expiresAt: 1_900_000_000, domain: 'www.workbuddy.ai' },
    account: { uid: 'fixture-global-uid' },
  }));
  const read = await readDshVaultSession({ roots: [vault] });
  assert.equal(read.region, 'global');
  assert.equal(read.credential.domain, 'www.workbuddy.ai');
});

test('encrypted desktop .info is decrypted via at-rest key, previewed safely, and imported without leaking tokens', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-at-rest-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = join(root, 'auth');
  await mkdir(auth, { recursive: true });
  const key = createHash('sha256').update('fixture-at-rest-b64-key', 'utf8').digest();

  const encryptedDoc = {
    auth: {
      accessToken: sealDesktopField('fixture-decrypted-access', key),
      refreshToken: sealDesktopField('fixture-decrypted-refresh', key),
      domain: sealDesktopField('www.workbuddy.cn', key),
      expiresAt: 1_900_000_000,
    },
    account: {
      uid: sealDesktopField('fixture-decrypted-uid-99', key),
      uin: sealDesktopField('54321', key),
      nickname: sealDesktopField('桌面猫娘', key),
      enterpriseId: sealDesktopField('ent-desktop', key),
    },
  };
  await writeFile(join(auth, 'workbuddy-desktop.info'), JSON.stringify(encryptedDoc));

  const session = await readDesktopSession({
    roots: [auth],
    decryptOptions: { keyFetcher: async () => key },
  });
  assert.equal(session.credential.accessToken, 'fixture-decrypted-access');
  assert.equal(session.credential.refreshToken, 'fixture-decrypted-refresh');
  assert.equal(session.credential.uid, 'fixture-decrypted-uid-99');
  assert.equal(session.credential.uin, '54321');
  assert.equal(session.credential.nickname, '桌面猫娘');
  assert.equal(session.credential.enterpriseId, 'ent-desktop');

  const store = new AccountStore(join(root, 'state'));
  await store.open();
  const candidates = await discoverDesktopCandidates({
    region: 'cn',
    dsh: { roots: [] },
    desktop: { roots: [auth] },
    accountStore: store,
    decryptOptions: { keyFetcher: async () => key },
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].encrypted, true);
  assert.equal(candidates[0].nickname, '桌面猫娘');
  assert.equal(candidates[0].alreadyImportedHint, false);
  assert.ok(candidates[0].uidMasked && !candidates[0].uidMasked.includes('fixture-decrypted-uid-99'));
  const serialized = JSON.stringify(candidates);
  assert.ok(!serialized.includes('fixture-decrypted-access'));
  assert.ok(!serialized.includes('fixture-decrypted-refresh'));

  const imported = await importDesktopSession(store, '', {
    candidate: candidates[0],
    region: 'cn',
    decryptOptions: { keyFetcher: async () => key },
  });
  assert.equal(imported.account.alias, '桌面猫娘');
  assert.equal(store.snapshot()[0].source, 'desktop-info');
  assert.equal(store.snapshot()[0].nickname, '桌面猫娘');
  assert.equal(store.snapshot()[0].enterpriseId, 'ent-desktop');

  const candidatesAfter = await discoverDesktopCandidates({
    region: 'cn',
    dsh: { roots: [] },
    desktop: { roots: [auth] },
    accountStore: store,
    decryptOptions: { keyFetcher: async () => key },
  });
  assert.equal(candidatesAfter[0].alreadyImportedHint, true);
});

test('discoverDesktopCandidates scans WORKBUDDY_AUTH_FILE and importAllDesktopCandidates batch-imports deduped accounts', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-batch-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'workbuddy-vault', 'cn');
  const explicitFile = join(root, 'custom-auth.info');
  await mkdir(vault, { recursive: true });

  await writeFile(join(vault, 'acc1.json'), JSON.stringify({
    auth: { accessToken: 'fixture-vault-access-1', refreshToken: 'fixture-vault-refresh-1', expiresAt: 1_900_000_000, lastRefreshTime: 1_700_000_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'fixture-uid-1', nickname: '一号' },
  }));
  await writeFile(join(vault, 'acc2.json'), JSON.stringify({
    auth: { accessToken: 'fixture-vault-access-2', refreshToken: 'fixture-vault-refresh-2', expiresAt: 1_900_000_000, domain: 'codebuddy.cn' },
    account: { uid: 'fixture-uid-2', nickname: '二号' },
  }));
  // Same uid as acc1 but older lastRefreshTime in explicit WORKBUDDY_AUTH_FILE -> deduped, fresher wins
  await writeFile(explicitFile, JSON.stringify({
    auth: { accessToken: 'fixture-older-desktop', refreshToken: 'fixture-older-refresh', expiresAt: 1_800_000_000, lastRefreshTime: 1_600_000_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'fixture-uid-1', nickname: '桌面一号' },
  }));

  const store = new AccountStore(join(root, 'state'));
  await store.open();
  await store.save({
    accessToken: 'fixture-existing-1',
    refreshToken: 'fixture-existing-r1',
    uid: 'fixture-uid-1',
    domain: 'www.workbuddy.cn',
    expiresAtMs: 1_700_000_000_000,
  }, '保留自定义别名');

  const candidates = await discoverDesktopCandidates({
    region: 'cn',
    dsh: { roots: [join(root, 'workbuddy-vault')] },
    desktop: { roots: [], authFile: explicitFile },
    accountStore: store,
  });
  assert.equal(candidates.length, 3);

  const batch = await importAllDesktopCandidates(store, candidates, { region: 'cn' });
  assert.equal(batch.imported, 1);
  assert.equal(batch.updated, 1);
  assert.equal(store.rows.length, 2);
  const row1 = store.rows.find((r) => store.credential(r.id).credential.uid === 'fixture-uid-1');
  const row2 = store.rows.find((r) => store.credential(r.id).credential.uid === 'fixture-uid-2');
  assert.equal(row1.alias, '保留自定义别名');
  assert.equal(row2.alias, '二号');
  assert.equal(store.credential(row1.id).credential.accessToken, 'fixture-vault-access-1');
});

test('syncDesktopCredentials only updates when live source is strictly newer and never writes source files', async (t) => {
  fakeNative();
  const root = await mkdtemp(join(tmpdir(), 'workbuddy-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = join(root, 'auth');
  await mkdir(auth, { recursive: true });
  const sourceFile = join(auth, 'workbuddy-desktop.info');

  const writeSource = async (accessToken, lastRefreshTime, expiresAt) => {
    const content = JSON.stringify({
      auth: { accessToken, refreshToken: 'fixture-sync-refresh', lastRefreshTime, expiresAt, domain: 'www.workbuddy.cn' },
      account: { uid: 'fixture-sync-uid', nickname: 'SyncUser' },
    });
    await writeFile(sourceFile, content);
    return content;
  };

  const store = new AccountStore(join(root, 'state'));
  await store.open();
  await store.save({
    accessToken: 'fixture-local-newer',
    refreshToken: 'fixture-local-refresh',
    uid: 'fixture-sync-uid',
    domain: 'www.workbuddy.cn',
    expiresAtMs: 1_900_000_000_000,
    lastRefreshAtMs: 1_750_000_000_000,
  }, 'Sync Alias');

  // Older source -> skipped
  const olderBytes = await writeSource('fixture-older-source', 1_700_000_000, 1_850_000_000);
  const firstSync = await syncDesktopCredentials(store, {
    region: 'cn',
    dsh: { roots: [] },
    desktop: { roots: [auth] },
  });
  assert.equal(firstSync.updated, 0);
  assert.equal(firstSync.skipped, 1);
  assert.equal(store.credential(store.rows[0].id).credential.accessToken, 'fixture-local-newer');
  assert.equal(await readFile(sourceFile, 'utf8'), olderBytes);

  // Strictly newer source -> updated, source untouched
  const newerBytes = await writeSource('fixture-newer-source', 1_760_000_000, 1_910_000_000);
  const secondSync = await syncDesktopCredentials(store, {
    region: 'cn',
    dsh: { roots: [] },
    desktop: { roots: [auth] },
  });
  assert.equal(secondSync.updated, 1);
  assert.equal(store.credential(store.rows[0].id).credential.accessToken, 'fixture-newer-source');
  assert.equal(store.rows[0].alias, 'Sync Alias');
  assert.equal(await readFile(sourceFile, 'utf8'), newerBytes);
});
