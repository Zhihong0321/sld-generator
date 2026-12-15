// Unit & integration tests for app/vault.js and app/settings-store.js.
// Run with: node app/test-vault.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SettingsStore, FIELDS, DEFAULTS } = require('./settings-store');
const {
  VAULT_FIELDS,
  SECRET_FIELDS,
  WrongPasswordError,
  encryptVault,
  decryptVault,
  readVaultFile,
  writeVaultFile,
  VaultManager,
} = require('./vault');

function makeMockSafeStorage(available = true) {
  const prefix = Buffer.from('MOCK-DPAPI:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.concat([prefix, Buffer.from(String(s), 'utf8').map((b) => b ^ 0x5a)]),
    decryptString: (buf) => {
      if (!buf.subarray(0, prefix.length).equals(prefix)) throw new Error('bad dpapi blob');
      return Buffer.from(buf.subarray(prefix.length).map((b) => b ^ 0x5a)).toString('utf8');
    },
  };
}

function assertNoSecretsInObj(obj, secrets) {
  const json = JSON.stringify(obj);
  for (const s of secrets) {
    assert(!json.includes(s), `Secret "${s}" leaked in serialized object`);
  }
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sld-vault-test-'));
  try {
    const sampleCreds = {
      baseUrl: 'https://llm.example.com/v1',
      model: 'test-model',
      apiKey: 'sk-secret-ai-key-123456',
      eapiBase: 'https://eapi.example.com',
      eapiKey: 'eapi-secret-key-654321',
      peBase: 'https://pe.example.com/v1',
      peModel: 'pe-vision-model',
      peEffort: 'high',
      peKey: 'pe-secret-key-abcdef',
    };
    const secretVals = SECRET_FIELDS.map((k) => sampleCreds[k]);

    // 1. encryptVault / decryptVault round-trip + no secret leakage in JSON
    const password = 'CompanyPassword!2026';
    const vaultObj = await encryptVault(sampleCreds, password);
    assert.strictEqual(vaultObj.version, 1);
    assert.strictEqual(vaultObj.cipher, 'aes-256-gcm');
    assert.deepStrictEqual(vaultObj.fields.sort(), [...VAULT_FIELDS].sort());
    assertNoSecretsInObj(vaultObj, secretVals);

    const decrypted = await decryptVault(vaultObj, password);
    assert.deepStrictEqual(decrypted, sampleCreds);

    // 2. Wrong password throws WrongPasswordError
    await assert.rejects(
      () => decryptVault(vaultObj, 'wrong-password'),
      (err) => err instanceof WrongPasswordError && err.code === 'WRONG_PASSWORD'
    );

    // 3. Tampered ciphertext, auth tag, or salt fails decryption
    const tamperBuf = (b64) => {
      const b = Buffer.from(b64, 'base64');
      b[0] ^= 0xff;
      return b.toString('base64');
    };
    await assert.rejects(() => decryptVault({ ...vaultObj, ciphertext: tamperBuf(vaultObj.ciphertext) }, password));
    await assert.rejects(() => decryptVault({ ...vaultObj, tag: tamperBuf(vaultObj.tag) }, password));
    await assert.rejects(() => decryptVault({ ...vaultObj, salt: tamperBuf(vaultObj.salt) }, password));

    // 4. VaultManager with no vault file
    const missingVaultFile = path.join(tmpDir, 'nonexistent.vault.json');
    const userData1 = path.join(tmpDir, 'ud1');
    const vmMissing = new VaultManager({ vaultFile: missingVaultFile, userDataDir: userData1, safeStorage: makeMockSafeStorage(true) });
    const stMissing = await vmMissing.init();
    assert.strictEqual(stMissing.exists, false);
    assert.strictEqual(stMissing.unlocked, false);
    assert.strictEqual(vmMissing.isLocked(), false);

    // 5. VaultManager with vault file (initially locked, status leaks zero secrets)
    const vaultFile = path.join(tmpDir, 'credentials.vault.json');
    writeVaultFile(vaultFile, vaultObj);
    const vm = new VaultManager({ vaultFile, userDataDir: userData1, safeStorage: makeMockSafeStorage(true) });
    const stInit = await vm.init();
    assert.strictEqual(stInit.exists, true);
    assert.strictEqual(stInit.unlocked, false);
    assert.strictEqual(vm.isLocked(), true);
    assertNoSecretsInObj(stInit, secretVals);

    // 6. unlock() with wrong password fails and stays locked
    const badUnlock = await vm.unlock('wrong-pw', { remember: true });
    assert.strictEqual(badUnlock.ok, false);
    assert.strictEqual(vm.isLocked(), true);

    // 7. unlock() with right password + mock safeStorage persists encrypted session (no plaintext password)
    const goodUnlock = await vm.unlock(password, { remember: true });
    assert.strictEqual(goodUnlock.ok, true);
    assert.strictEqual(goodUnlock.status.unlocked, true);
    assert.strictEqual(goodUnlock.status.remembered, true);
    assert.strictEqual(vm.isLocked(), false);
    assert.deepStrictEqual(vm.getCredentials(), sampleCreds);
    assertNoSecretsInObj(goodUnlock.status, secretVals);

    const sessionFile = path.join(userData1, 'vault-session.bin');
    assert(fs.existsSync(sessionFile), 'vault-session.bin should exist');
    const sessionRaw = fs.readFileSync(sessionFile);
    assert(!sessionRaw.toString('utf8').includes(password), 'vault-session.bin must not contain plaintext password');

    // 8. New VaultManager instance auto-unlocks via persisted session
    const vm2 = new VaultManager({ vaultFile, userDataDir: userData1, safeStorage: makeMockSafeStorage(true) });
    const st2 = await vm2.init();
    assert.strictEqual(st2.unlocked, true);
    assert.strictEqual(st2.remembered, true);
    assert.deepStrictEqual(vm2.getCredentials(), sampleCreds);
    assertNoSecretsInObj(st2, secretVals);

    // 9. Key rotation with SAME password -> new VaultManager.init() picks up new keys
    const rotatedCreds = { ...sampleCreds, apiKey: 'sk-rotated-ai-key-999999', eapiKey: 'eapi-rotated-key-888888' };
    writeVaultFile(vaultFile, await encryptVault(rotatedCreds, password));
    const vm3 = new VaultManager({ vaultFile, userDataDir: userData1, safeStorage: makeMockSafeStorage(true) });
    const st3 = await vm3.init();
    assert.strictEqual(st3.unlocked, true);
    assert.strictEqual(vm3.getCredentials().apiKey, 'sk-rotated-ai-key-999999');
    assert.strictEqual(vm3.getCredentials().eapiKey, 'eapi-rotated-key-888888');

    // 10. Password rotation -> clears stale session, stays locked, sets reason
    const newPassword = 'RotatedPassword!2027';
    writeVaultFile(vaultFile, await encryptVault(rotatedCreds, newPassword));
    const vm4 = new VaultManager({ vaultFile, userDataDir: userData1, safeStorage: makeMockSafeStorage(true) });
    const st4 = await vm4.init();
    assert.strictEqual(st4.unlocked, false);
    assert.strictEqual(st4.remembered, false);
    assert(st4.reason && st4.reason.length > 0, 'Expected reason after password rotation');
    assert(!fs.existsSync(sessionFile), 'Stale vault-session.bin should be deleted');

    // Re-unlock with new password, then test lock() (11)
    const reUnlock = await vm4.unlock(newPassword, { remember: true });
    assert.strictEqual(reUnlock.ok, true);
    assert(fs.existsSync(sessionFile));
    const lockRes = vm4.lock();
    assert.strictEqual(lockRes.ok, true);
    assert.strictEqual(lockRes.status.unlocked, false);
    assert.strictEqual(lockRes.status.remembered, false);
    assert(!fs.existsSync(sessionFile), 'lock() should delete vault-session.bin');
    assert.deepStrictEqual(vm4.getCredentials(), {});

    // 12. Unavailable safeStorage allows in-memory unlock without creating session file
    const userData2 = path.join(tmpDir, 'ud2');
    const vmNoDpapi = new VaultManager({ vaultFile, userDataDir: userData2, safeStorage: makeMockSafeStorage(false) });
    await vmNoDpapi.init();
    const memUnlock = await vmNoDpapi.unlock(newPassword, { remember: true });
    assert.strictEqual(memUnlock.ok, true);
    assert.strictEqual(memUnlock.status.unlocked, true);
    assert.strictEqual(memUnlock.status.remembered, false);
    assert(!fs.existsSync(path.join(userData2, 'vault-session.bin')));

    // 13. SettingsStore raw(), clearKeys(), and precedence (unlocked vault > manual settings.json > DEFAULTS)
    const storeDir = path.join(tmpDir, 'store');
    const store = new SettingsStore(storeDir);
    store.set({ uploaderName: 'Alice', apiKey: 'stale-manual-key', eapiKey: 'manual-eapi-key' });
    assert.deepStrictEqual(store.raw(), { uploaderName: 'Alice', apiKey: 'stale-manual-key', eapiKey: 'manual-eapi-key' });

    const resolveEffective = (raw, vaultCreds) => {
      const out = {};
      for (const k of FIELDS) {
        if (typeof vaultCreds[k] === 'string' && vaultCreds[k].trim() !== '') out[k] = vaultCreds[k].trim();
        else if (typeof raw[k] === 'string' && raw[k].trim() !== '') out[k] = raw[k].trim();
        else out[k] = DEFAULTS[k];
      }
      return out;
    };

    const effWhenUnlocked = resolveEffective(store.raw(), vmNoDpapi.getCredentials());
    assert.strictEqual(effWhenUnlocked.apiKey, rotatedCreds.apiKey);
    assert.strictEqual(effWhenUnlocked.eapiKey, rotatedCreds.eapiKey);
    assert.strictEqual(effWhenUnlocked.python, DEFAULTS.python);

    const effWhenLocked = resolveEffective(store.raw(), {});
    assert.strictEqual(effWhenLocked.apiKey, 'stale-manual-key');
    assert.strictEqual(effWhenLocked.eapiKey, 'manual-eapi-key');

    store.clearKeys(VAULT_FIELDS);
    assert.deepStrictEqual(store.raw(), { uploaderName: 'Alice' });
    const effAfterClear = resolveEffective(store.raw(), vmNoDpapi.getCredentials());
    assert.strictEqual(effAfterClear.apiKey, rotatedCreds.apiKey);

    // Sanity check readVaultFile on missing path
    assert.strictEqual(readVaultFile(missingVaultFile), null);

    console.log('All 13 vault & settings-store tests passed OK.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
