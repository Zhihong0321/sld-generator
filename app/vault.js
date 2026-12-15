// Encrypted company credential vault for SLD Studio.
// Uses AES-256-GCM authenticated encryption with a scrypt-derived key, and optionally
// remembers the unlock password per-PC via Electron's OS-backed safeStorage (DPAPI on Windows).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VAULT_FIELDS = ['baseUrl', 'model', 'apiKey', 'eapiBase', 'eapiKey', 'peBase', 'peModel', 'peEffort', 'peKey'];
const SECRET_FIELDS = ['apiKey', 'eapiKey', 'peKey'];
const VAULT_AAD = Buffer.from('sld-studio-vault-v1', 'utf8');
const DEFAULT_SCRYPT = { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

class WrongPasswordError extends Error {
  constructor(message = 'Incorrect password.') {
    super(message);
    this.name = 'WrongPasswordError';
    this.code = 'WRONG_PASSWORD';
  }
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function deriveKey(password, saltBuf, params = DEFAULT_SCRYPT) {
  const N = Number(params?.N ?? DEFAULT_SCRYPT.N);
  const r = Number(params?.r ?? DEFAULT_SCRYPT.r);
  const p = Number(params?.p ?? DEFAULT_SCRYPT.p);
  if (!isPowerOfTwo(N) || N < 1024 || N > 262144) throw new Error('Invalid scrypt N parameter.');
  if (!Number.isInteger(r) || r < 1 || r > 16) throw new Error('Invalid scrypt r parameter.');
  if (!Number.isInteger(p) || p < 1 || p > 4) throw new Error('Invalid scrypt p parameter.');
  const maxmem = Math.max(128 * 1024 * 1024, 256 * N * r);
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, saltBuf, 32, { N, r, p, maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function filterCredentials(input) {
  const clean = {};
  for (const k of VAULT_FIELDS) {
    const v = input?.[k];
    if (typeof v === 'string' && v.trim() !== '') {
      clean[k] = v.trim();
    }
  }
  return clean;
}

async function encryptVault(credentials, password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string.');
  }
  const clean = filterCredentials(credentials);
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(password, salt, DEFAULT_SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(VAULT_AAD);
  const plaintext = Buffer.from(JSON.stringify({ credentials: clean }), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    version: 1,
    kdf: 'scrypt',
    scrypt: { N: DEFAULT_SCRYPT.N, r: DEFAULT_SCRYPT.r, p: DEFAULT_SCRYPT.p },
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: enc.toString('base64'),
    updatedAt: new Date().toISOString(),
    fields: Object.keys(clean),
  };
}

function decodeBase64Field(val, name, expectedLen = null) {
  if (typeof val !== 'string' || !val) throw new Error(`Missing vault field: ${name}`);
  const buf = Buffer.from(val, 'base64');
  if (expectedLen !== null && buf.length !== expectedLen) {
    throw new Error(`Invalid vault field length: ${name}`);
  }
  return buf;
}

async function decryptVault(vaultObj, password) {
  if (!vaultObj || typeof vaultObj !== 'object') throw new Error('Invalid vault object.');
  if (vaultObj.version !== 1) throw new Error(`Unsupported vault version: ${vaultObj.version}`);
  if (vaultObj.kdf !== 'scrypt') throw new Error(`Unsupported vault KDF: ${vaultObj.kdf}`);
  if (vaultObj.cipher !== 'aes-256-gcm') throw new Error(`Unsupported vault cipher: ${vaultObj.cipher}`);

  const salt = decodeBase64Field(vaultObj.salt, 'salt', 32);
  const iv = decodeBase64Field(vaultObj.iv, 'iv', 12);
  const tag = decodeBase64Field(vaultObj.tag, 'tag', 16);
  const ciphertext = decodeBase64Field(vaultObj.ciphertext, 'ciphertext');

  const key = await deriveKey(String(password ?? ''), salt, vaultObj.scrypt);
  let decrypted;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(VAULT_AAD);
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new WrongPasswordError('Incorrect password.');
  }

  let parsed;
  try {
    parsed = JSON.parse(decrypted);
  } catch {
    throw new Error('Decrypted vault payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.credentials || typeof parsed.credentials !== 'object') {
    throw new Error('Decrypted vault payload is missing credentials.');
  }
  return filterCredentials(parsed.credentials);
}

function readVaultFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const j = JSON.parse(text);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not a vault object');
  return j;
}

function writeVaultFile(filePath, vaultObj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(vaultObj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

class VaultManager {
  constructor({ vaultFile, userDataDir, safeStorage }) {
    this.vaultFile = vaultFile;
    this.userDataDir = userDataDir;
    this.sessionFile = path.join(userDataDir, 'vault-session.bin');
    this.safeStorage = safeStorage;
    this.meta = null;
    this.credentials = null;
    this.remembered = false;
    this.reason = null;
    this.problem = null;
  }

  canRemember() {
    return Boolean(
      this.safeStorage &&
      typeof this.safeStorage.isEncryptionAvailable === 'function' &&
      this.safeStorage.isEncryptionAvailable()
    );
  }

  loadVaultMeta() {
    try {
      this.meta = readVaultFile(this.vaultFile);
      this.problem = null;
    } catch (e) {
      this.meta = null;
      this.problem = `Could not read ${path.basename(this.vaultFile)}: ${e.message}`;
    }
  }

  removeSessionFile() {
    try {
      if (fs.existsSync(this.sessionFile)) fs.unlinkSync(this.sessionFile);
    } catch { /* ignore */ }
  }

  async init() {
    this.loadVaultMeta();
    if (!this.meta) return this.status();

    if (fs.existsSync(this.sessionFile) && this.canRemember()) {
      try {
        const buf = fs.readFileSync(this.sessionFile);
        const password = this.safeStorage.decryptString(buf);
        const creds = await decryptVault(this.meta, password);
        this.credentials = creds;
        this.remembered = true;
        this.reason = null;
      } catch (e) {
        this.removeSessionFile();
        this.credentials = null;
        this.remembered = false;
        if (e && e.code === 'WRONG_PASSWORD') {
          this.reason = 'The company password was updated. Please enter the new password.';
        }
      }
    }
    return this.status();
  }

  async unlock(password, { remember = true } = {}) {
    this.loadVaultMeta();
    if (!this.meta) {
      return { ok: false, error: this.problem || 'No company credential vault file found.' };
    }
    if (typeof password !== 'string' || !password) {
      return { ok: false, error: 'Enter the password.' };
    }

    let creds;
    try {
      creds = await decryptVault(this.meta, password);
    } catch (e) {
      if (e && e.code === 'WRONG_PASSWORD') return { ok: false, error: 'Incorrect password.' };
      return { ok: false, error: `Could not unlock vault: ${e.message}` };
    }

    this.credentials = creds;
    this.reason = null;

    if (remember && this.canRemember()) {
      try {
        fs.mkdirSync(this.userDataDir, { recursive: true });
        const encBuf = this.safeStorage.encryptString(password);
        const tmp = `${this.sessionFile}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, encBuf);
        fs.renameSync(tmp, this.sessionFile);
        this.remembered = true;
      } catch {
        this.remembered = false;
      }
    } else {
      this.removeSessionFile();
      this.remembered = false;
    }

    return { ok: true, status: this.status() };
  }

  lock() {
    this.credentials = null;
    this.remembered = false;
    this.reason = null;
    this.removeSessionFile();
    return { ok: true, status: this.status() };
  }

  getCredentials() {
    return this.credentials ? { ...this.credentials } : {};
  }

  isLocked() {
    return Boolean(this.meta && !this.credentials);
  }

  status() {
    const fields = Array.isArray(this.meta?.fields) ? this.meta.fields : [];
    const c = this.credentials || {};
    const unlocked = Boolean(this.meta && this.credentials);
    return {
      exists: Boolean(this.meta),
      unlocked,
      remembered: this.remembered,
      canRemember: this.canRemember(),
      updatedAt: this.meta?.updatedAt || null,
      reason: this.reason,
      problem: this.problem,
      fields,
      services: {
        ai: {
          configured: unlocked ? Boolean(c.apiKey) : fields.includes('apiKey'),
          baseUrl: unlocked ? (c.baseUrl || '') : '',
          model: unlocked ? (c.model || '') : '',
        },
        eapi: {
          configured: unlocked ? Boolean(c.eapiKey) : fields.includes('eapiKey'),
          baseUrl: unlocked ? (c.eapiBase || '') : '',
        },
        pe: {
          configured: unlocked ? Boolean(c.peKey) : fields.includes('peKey'),
          baseUrl: unlocked ? (c.peBase || '') : '',
          model: unlocked ? (c.peModel || '') : '',
          effort: unlocked ? (c.peEffort || '') : '',
        },
      },
    };
  }
}

module.exports = {
  VAULT_FIELDS,
  SECRET_FIELDS,
  VAULT_AAD,
  DEFAULT_SCRYPT,
  WrongPasswordError,
  encryptVault,
  decryptVault,
  readVaultFile,
  writeVaultFile,
  VaultManager,
};
