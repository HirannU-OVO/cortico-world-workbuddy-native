import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFacts, requireNativeHost, requireNativeMain } from '../src/native-host.js';
import { fakeNative } from './helpers.mjs';

test('nativeFacts reports canLogin from encryption availability and loginMode panel-browser-qr in Node Core', () => {
  const host = fakeNative();
  const prevCanOpen = host.canOpenExternal;
  host.canOpenExternal = false;
  try {
    const facts = nativeFacts();
    assert.equal(facts.encryption, true);
    assert.equal(facts.canOpenExternal, false);
    assert.equal(facts.canLogin, true);
    assert.equal(facts.loginMode, process.type === 'browser' ? 'electron-main' : 'panel-browser-qr');
  } finally {
    host.canOpenExternal = prevCanOpen;
  }
});

test('nativeFacts disables canLogin when neither hostEncryption nor DPAPI is available', () => {
  const host = fakeNative();
  const prevAvailable = host.isEncryptionAvailable;
  host.isEncryptionAvailable = () => false;
  try {
    const facts = nativeFacts();
    if (process.platform === 'win32') {
      // On Windows with koffi DPAPI available, DPAPI alone satisfies encryption + canLogin
      assert.equal(facts.encryption, true);
      assert.equal(facts.canLogin, true);
      assert.equal(facts.encryptionBackend, 'dpapi-currentuser');
      assert.ok(requireNativeHost());
      assert.ok(requireNativeMain());
    } else {
      assert.equal(facts.encryption, false);
      assert.equal(facts.canLogin, false);
    }
  } finally {
    host.isEncryptionAvailable = prevAvailable;
  }
});
