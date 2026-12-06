import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { AccountStore } from '../src/accounts.js';
import { MAX_TRANSFER_BYTES, applyImport, exportAccounts, previewImport } from '../src/transfer.js';
import { fakeNative, tempDir } from './helpers.mjs';

test('exportAccounts emits DSH-compatible JSON array for the selected region only', async (t) => {
  fakeNative();
  const dir = await tempDir('transfer-export-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new AccountStore(dir);
  await store.open();

  await store.save(
    {
      accessToken: 'fixture-cn-access',
      refreshToken: 'fixture-cn-refresh',
      uid: 'fixture-cn-uid',
      uin: '10086',
      nickname: '国内主号',
      enterpriseId: 'ent-cn',
      domain: 'www.workbuddy.cn',
      expiresAtMs: 1_900_000_000_000,
      refreshExpiresAtMs: 1_910_000_000_000,
      source: 'oauth',
    },
    'CN Main',
  );
  await store.save(
    {
      accessToken: 'fixture-global-access',
      refreshToken: 'fixture-global-refresh',
      uid: 'fixture-global-uid',
      domain: 'www.workbuddy.ai',
      expiresAtMs: 1_900_000_000_000,
    },
    'Global Main',
  );

  const exportedCn = exportAccounts(store, { region: 'cn' });
  assert.equal(exportedCn.length, 1);
  assert.deepEqual(
    {
      uid: exportedCn[0].uid,
      nickname: exportedCn[0].nickname,
      domain: exportedCn[0].domain,
      access_token: exportedCn[0].access_token,
      refresh_token: exportedCn[0].refresh_token,
      expiresAt: exportedCn[0].expiresAt,
      refreshExpiresAt: exportedCn[0].refreshExpiresAt,
      enterpriseId: exportedCn[0].enterpriseId,
    },
    {
      uid: 'fixture-cn-uid',
      nickname: '国内主号',
      domain: 'www.workbuddy.cn',
      access_token: 'fixture-cn-access',
      refresh_token: 'fixture-cn-refresh',
      expiresAt: 1_900_000_000_000,
      refreshExpiresAt: 1_910_000_000_000,
      enterpriseId: 'ent-cn',
    },
  );
  assert.equal(exportedCn[0].auth_raw.account.uin, '10086');
});

test('previewImport strips *_raw except auth_raw, enforces 64 MiB limit, and never leaks tokens', () => {
  const payload = JSON.stringify({
    accounts: [
      {
        uid: 'fixture-uid-12345',
        nickname: '小鱼干号',
        domain: 'codebuddy.cn',
        access_token: 'fixture-secret-access',
        refresh_token: 'fixture-secret-refresh',
        expiresAt: 1_900_000_000_000,
        usage_raw: { huge: 'should-be-dropped' },
        auth_raw: { account: { uin: '88888' } },
      },
      {
        uid: 'fixture-global-99999',
        nickname: 'Global',
        domain: 'www.workbuddy.ai',
        access_token: 'fixture-global-secret',
      },
    ],
  });

  const preview = previewImport(payload, { region: 'cn' });
  assert.equal(preview.total, 2);
  assert.equal(preview.validCount, 1);
  assert.equal(preview.skippedCount, 1);
  assert.equal(preview.accounts[0].hasToken, true);
  assert.equal(preview.accounts[0].regionMatch, true);
  assert.equal(preview.accounts[0].nickname, '小鱼干号');
  assert.notEqual(preview.accounts[0].uidMasked, 'fixture-uid-12345');
  assert.equal(preview.accounts[1].regionMatch, false);
  const serialized = JSON.stringify(preview);
  assert.ok(!serialized.includes('fixture-secret-access'));
  assert.ok(!serialized.includes('fixture-secret-refresh'));
  assert.ok(!serialized.includes('fixture-global-secret'));

  assert.throws(() => previewImport(Buffer.alloc(MAX_TRANSFER_BYTES + 1, 0x20), { region: 'cn' }), /64 MiB/);
});

test('applyImport supports wrappers, recovers uin/uid from auth_raw, enforces region, and round-trips exports', async (t) => {
  fakeNative();
  const dir1 = await tempDir('transfer-apply-1-');
  const dir2 = await tempDir('transfer-apply-2-');
  t.after(async () => {
    await rm(dir1, { recursive: true, force: true });
    await rm(dir2, { recursive: true, force: true });
  });

  const store1 = new AccountStore(dir1);
  await store1.open();
  await store1.save(
    {
      accessToken: 'fixture-orig-access',
      refreshToken: 'fixture-orig-refresh',
      uid: 'fixture-uid-roundtrip',
      uin: '77777',
      nickname: 'RoundTrip',
      domain: 'www.workbuddy.cn',
      expiresAtMs: 1_900_000_000_000,
      source: 'oauth',
    },
    'Original Alias',
  );

  const exportedJson = JSON.stringify(exportAccounts(store1, { region: 'cn' }));

  const store2 = new AccountStore(dir2);
  await store2.open();
  const first = await applyImport(store2, exportedJson, { region: 'cn' });
  assert.deepEqual(first, { imported: 1, updated: 0, skipped: 0, errors: [] });
  assert.equal(store2.snapshot()[0].source, 'transfer');
  assert.equal(store2.snapshot()[0].nickname, 'RoundTrip');
  assert.equal(store2.credential(store2.rows[0].id).credential.uin, '77777');

  // Re-importing with missing top-level uid but auth_raw.account recovers identity & updates without duplicating
  const wrapped = JSON.stringify({
    data: {
      records: [
        {
          domain: 'copilot.tencent.com',
          access_token: 'fixture-updated-access',
          refresh_token: 'fixture-updated-refresh',
          expiresAt: 1_950_000_000, // seconds normalized to ms
          extra_raw: { junk: true },
          auth_raw: {
            account: { uid: 'fixture-uid-roundtrip', uin: '77777' },
          },
        },
        {
          uid: 'fixture-cross-region',
          domain: 'www.workbuddy.ai',
          access_token: 'fixture-cross-access',
        },
        {
          uid: 'fixture-no-token',
          domain: 'www.workbuddy.cn',
        },
      ],
    },
  });

  const second = await applyImport(store2, wrapped, { region: 'cn' });
  assert.equal(second.imported, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.skipped, 2);
  assert.equal(second.errors.length, 2);
  assert.equal(store2.rows.length, 1);
  const updatedCred = store2.credential(store2.rows[0].id).credential;
  assert.equal(updatedCred.accessToken, 'fixture-updated-access');
  assert.equal(updatedCred.expiresAtMs, 1_950_000_000_000);
});
