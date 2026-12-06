import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { win32 } from 'node:path';
import {
  clearAtRestKeyCache,
  decryptDesktopDocument,
  deriveAtRestKey,
  deriveAtRestKeyId,
  fetchAtRestKeyPayload,
  fieldAad,
  findWorkbuddyAppExecutable,
  hasEncryptedCredentialFields,
  isEncryptedFieldWrapper,
  openEncryptedField,
  readAtRestKey,
  resolveVersionedWindowsExecutable,
  windowsRegistryAppExecutable,
  workbuddyAppExecutableCandidates,
} from '../src/at-rest.js';

function sealField(plaintext, key, suite = 1) {
  const keyId = deriveAtRestKeyId(key);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(fieldAad(keyId, suite));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const envelope = Buffer.from(
    JSON.stringify({
      suite,
      keyId,
      nonce: nonce.toString('base64'),
      authTag: authTag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }),
    'utf8',
  ).toString('base64');
  return { $wbEncrypted: 1, envelope };
}

test('deriveAtRestKey hashes the base64 string UTF-8 bytes, not decoded bytes', () => {
  const secretB64 = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64');
  const payload = JSON.stringify({ atRestSecretKey: secretB64 });
  const key = deriveAtRestKey(payload);
  assert.equal(key.length, 32);
  assert.deepEqual(key, createHash('sha256').update(secretB64, 'utf8').digest());
  assert.notDeepEqual(key, createHash('sha256').update(Buffer.from(secretB64, 'base64')).digest());
  assert.equal(deriveAtRestKeyId(key), createHash('sha256').update(key).digest('hex').slice(0, 16));
});

test('fieldAad encodes exact transcript and rejects malformed keyId', () => {
  const aad = fieldAad('0123456789abcdef', 1);
  assert.equal(aad.subarray(0, 7).toString('ascii'), 'WB-AAD\0');
  assert.equal(aad[7], 1);
  assert.equal(aad.readUInt32BE(8), 5);
  assert.equal(aad.subarray(12, 17).toString('utf8'), 'WBEV1');
  assert.equal(aad.readUInt32BE(17), 6);
  assert.equal(aad.subarray(21, 27).toString('utf8'), 'sym-v1');
  assert.equal(aad.readUInt32BE(27), 1);
  assert.equal(aad.readUInt32BE(31), 16);
  assert.equal(aad.subarray(35, 51).toString('utf8'), '0123456789abcdef');
  assert.deepEqual([...aad.subarray(51)], [2, 0, 0]);
  assert.throws(() => fieldAad('not-hex', 1));
});

test('openEncryptedField verifies AAD, keyId, and GCM authTag; decryptDesktopDocument opens all 7 fields', async () => {
  const secret = 'fixture-secret-base64-string';
  const key = deriveAtRestKey(JSON.stringify({ atRestSecretKey: secret }));
  const doc = {
    auth: {
      accessToken: sealField('fixture-access-secret', key),
      refreshToken: sealField('fixture-refresh-secret', key),
      domain: sealField('www.workbuddy.cn', key),
      expiresAt: 1_900_000_000,
    },
    account: {
      uid: sealField('fixture-uid-123', key),
      uin: sealField('10001', key),
      nickname: sealField('猫娘测试号', key),
      enterpriseId: sealField('ent-99', key),
    },
  };

  assert.equal(isEncryptedFieldWrapper(doc.auth.accessToken), true);
  assert.equal(hasEncryptedCredentialFields(doc), true);

  const decrypted = await decryptDesktopDocument(doc, { keyFetcher: async () => key });
  assert.equal(decrypted.auth.accessToken, 'fixture-access-secret');
  assert.equal(decrypted.auth.refreshToken, 'fixture-refresh-secret');
  assert.equal(decrypted.auth.domain, 'www.workbuddy.cn');
  assert.equal(decrypted.account.uid, 'fixture-uid-123');
  assert.equal(decrypted.account.uin, '10001');
  assert.equal(decrypted.account.nickname, '猫娘测试号');
  assert.equal(decrypted.account.enterpriseId, 'ent-99');

  // Wrong key fails loudly with keyId mismatch
  const wrongKey = deriveAtRestKey(JSON.stringify({ atRestSecretKey: 'other-secret' }));
  assert.throws(() => openEncryptedField(doc.auth.accessToken, wrongKey), /belongs to key/);

  // Tampered suite changes AAD and must fail GCM auth verification
  const env = JSON.parse(Buffer.from(doc.auth.accessToken.envelope, 'base64').toString('utf8'));
  env.suite = 2;
  const tampered = { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify(env)).toString('base64') };
  assert.throws(() => openEncryptedField(tampered, key));

  // decryptDesktopDocument rejects cleanly without leaking ciphertext when key is unavailable
  await assert.rejects(
    () => decryptDesktopDocument(doc, { keyFetcher: async () => undefined }),
    (err) => err.code === 'WORKBUDDY_DESKTOP_ENCRYPTED' && !err.message.includes('fixture-'),
  );
});

test('5.12.x versioned Windows executable resolution corrects stub paths', () => {
  const base = 'C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddy';
  const stub = win32.join(base, 'WorkBuddy.exe');
  const realExe = win32.join(base, 'versions', '5.12.1', 'WorkBuddy-app.exe');

  // Non-versioned install with resources/app.asar keeps original exe
  assert.equal(
    resolveVersionedWindowsExecutable(stub, {
      exists: (p) => p === win32.join(base, 'resources', 'app.asar'),
    }),
    stub,
  );

  // Versioned 5.12.x stub resolves via activation.record line 4
  assert.equal(
    resolveVersionedWindowsExecutable(stub, {
      exists: (p) => p === realExe,
      readFile: (p) => (p === win32.join(base, 'activation.record') ? 'a\nb\nc\n5.12.1\n' : undefined),
    }),
    realExe,
  );

  // Fallback via .versioned-layout-complete.json
  assert.equal(
    resolveVersionedWindowsExecutable(stub, {
      exists: (p) => p === realExe,
      readDir: () => ['5.12.1'],
      readFile: (p) =>
        p === win32.join(base, 'versions', '5.12.1', '.versioned-layout-complete.json')
          ? JSON.stringify({ version: '5.12.1', executable: 'C:\\other\\WorkBuddy-app.exe' })
          : undefined,
    }),
    realExe,
  );
});

test('Windows registry discovery and candidate order honor env -> default -> HKCU/HKLM/WOW6432Node', () => {
  const queries = [];
  const exe = windowsRegistryAppExecutable((args) => {
    queries.push(args[1]);
    if (args[1].startsWith('HKLM\\SOFTWARE\\WOW6432Node')) {
      return [
        'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy',
        '    DisplayIcon    REG_SZ    "E:\\WorkBuddy\\WorkBuddy.exe",0',
      ].join('\r\n');
    }
    return undefined;
  });
  assert.equal(exe, 'E:\\WorkBuddy\\WorkBuddy.exe');
  assert.equal(queries.length, 3);

  const candidates = workbuddyAppExecutableCandidates('win32', 'C:\\Users\\u', {
    WORKBUDDY_APP_EXECUTABLE: 'D:\\Custom\\WorkBuddy.exe',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  });
  assert.equal(candidates[0], 'D:\\Custom\\WorkBuddy.exe');
  assert.ok(candidates.includes('C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe'));

  const found = findWorkbuddyAppExecutable({
    platform: 'win32',
    env: {},
    readRegistryAppPath: () => 'E:\\WorkBuddy\\WorkBuddy.exe',
    probe: {
      exists: (p) => p === 'E:\\WorkBuddy\\WorkBuddy.exe' || p === 'E:\\WorkBuddy\\resources\\app.asar',
    },
  });
  assert.equal(found, 'E:\\WorkBuddy\\WorkBuddy.exe');
});

test('readAtRestKey caches success for process lifetime and failures for 60s', async (t) => {
  clearAtRestKeyCache();
  t.after(() => clearAtRestKeyCache());

  let nowMs = 1_000_000;
  let calls = 0;
  const execFail = (_exe, _args, _opts, cb) => {
    calls++;
    cb(new Error('not installed'), '', '');
  };
  await assert.rejects(
    () => readAtRestKey({ findExecutable: () => 'C:\\WorkBuddy.exe', execFileImpl: execFail, now: () => nowMs }),
    /did not provide/,
  );
  assert.equal(calls, 1);

  // Within 60s failure TTL, returns undefined without spawning again
  assert.equal(
    await readAtRestKey({ findExecutable: () => 'C:\\WorkBuddy.exe', execFileImpl: execFail, now: () => nowMs + 30_000 }),
    undefined,
  );
  assert.equal(calls, 1);

  // After 60s TTL expires, retries and caches success for process lifetime
  nowMs += 65_000;
  const payload = JSON.stringify({ atRestSecretKey: 'fixture-cached-secret' });
  const execOk = (exe, args, opts, cb) => {
    calls++;
    assert.equal(exe, 'C:\\WorkBuddy.exe');
    assert.equal(args[0], '-e');
    assert.ok(args[1].includes('electron_browser_workbuddy_storage'));
    assert.equal(opts.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.timeout, 15000);
    cb(null, payload, '');
  };
  const key1 = await readAtRestKey({ findExecutable: () => 'C:\\WorkBuddy.exe', execFileImpl: execOk, now: () => nowMs });
  const key2 = await readAtRestKey({ findExecutable: () => 'C:\\WorkBuddy.exe', execFileImpl: execOk, now: () => nowMs + 999_999 });
  assert.equal(calls, 2);
  assert.deepEqual(key1, key2);
  assert.deepEqual(key1, deriveAtRestKey(payload));

  // Direct fetchAtRestKeyPayload rejects empty stdout
  await assert.rejects(
    () => fetchAtRestKeyPayload('C:\\WorkBuddy.exe', { execFileImpl: (_e, _a, _o, cb) => cb(null, '   ', '') }),
    /empty at-rest key/,
  );
});
