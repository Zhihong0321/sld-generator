#!/usr/bin/env node
// Admin CLI to pack, rotate, or verify the encrypted company credentials vault
// (`app/credentials.vault.json`) for SLD Studio.
//
// Usage:
//   node app/pack-vault.js
//   node app/pack-vault.js --verify
//   node app/pack-vault.js --from-json creds.json [--out path/to/vault.json]

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { DEFAULTS } = require('./settings-store');
const {
  VAULT_FIELDS,
  SECRET_FIELDS,
  encryptVault,
  decryptVault,
  readVaultFile,
  writeVaultFile,
} = require('./vault');

const DEFAULT_OUT = path.join(__dirname, 'credentials.vault.json');
const LEGACY_VAULT = 'D:\\Tools\\my-vault\\vault.json';

function parseArgs(argv) {
  const opts = { verify: false, fromJson: null, out: DEFAULT_OUT, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verify') opts.verify = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--from-json' && argv[i + 1]) opts.fromJson = path.resolve(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else throw new Error(`Unknown or incomplete option: ${a}`);
  }
  return opts;
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function userDataSettingsPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'sld-studio', 'settings.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'sld-studio', 'settings.json');
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(cfg, 'sld-studio', 'settings.json');
}

function findLegacyEntry(obj, name) {
  if (!obj) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = findLegacyEntry(item, name);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof obj === 'object') {
    if (obj.name === name) return obj;
    for (const v of Object.values(obj)) {
      const hit = findLegacyEntry(v, name);
      if (hit) return hit;
    }
  }
  return null;
}

function discoverDefaults() {
  const detected = {};
  for (const k of VAULT_FIELDS) detected[k] = DEFAULTS[k] || '';

  const legacy = readJsonSafe(LEGACY_VAULT);
  if (legacy) {
    const pe = findLegacyEntry(legacy, 'LINGSUAN_API_KEY');
    if (pe?.secret) detected.peKey = String(pe.secret).trim();
    if (pe?.baseUrl) detected.peBase = String(pe.baseUrl).trim();
  }

  const settings = readJsonSafe(userDataSettingsPath());
  if (settings && typeof settings === 'object') {
    for (const k of VAULT_FIELDS) {
      if (typeof settings[k] === 'string' && settings[k].trim()) {
        detected[k] = settings[k].trim();
      }
    }
  }

  return detected;
}

function maskSecret(val) {
  if (!val) return '(empty)';
  const s = String(val);
  if (s.length <= 8) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 5)}***${s.slice(-4)}`;
}

function askLine(rl, prompt) {
  return new Promise((resolve) => rl.question(prompt, (ans) => resolve(ans)));
}

function askPassword(prompt) {
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
      rl.question(prompt, (ans) => {
        rl.close();
        resolve(ans.replace(/\r?\n$/, ''));
      });
    });
  }

  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(Boolean(wasRaw));
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

function printSummary(creds, outFile) {
  console.log('\nVault contents:');
  console.log(`  AI LLM:      ${creds.baseUrl || '(default)'} · model=${creds.model || '(default)'} · apiKey=${maskSecret(creds.apiKey)}`);
  console.log(`  Invoices:    ${creds.eapiBase || '(default)'} · eapiKey=${maskSecret(creds.eapiKey)}`);
  console.log(`  PE drawing:  ${creds.peBase || '(default)'} · model=${creds.peModel || '(default)'} · effort=${creds.peEffort || '(default)'} · peKey=${maskSecret(creds.peKey)}`);
  if (outFile) console.log(`  File:        ${outFile}`);
}

async function promptCredentials(detected) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const groups = [
    {
      title: '1) AI (OpenAI-compatible API)',
      fields: [
        ['baseUrl', 'Base URL'],
        ['model', 'Model'],
        ['apiKey', 'API key'],
      ],
    },
    {
      title: '2) Invoices API (e-api)',
      fields: [
        ['eapiBase', 'Base URL'],
        ['eapiKey', 'API key'],
      ],
    },
    {
      title: '3) PE drawing AI (OpenAI Responses API)',
      fields: [
        ['peBase', 'Base URL'],
        ['peModel', 'Model'],
        ['peEffort', 'Reasoning effort (low/medium/high)'],
        ['peKey', 'API key'],
      ],
    },
  ];

  console.log('SLD Studio — Pack Company Credentials Vault');
  console.log('Press Enter to keep the detected value, or type "-" to leave blank.\n');

  const creds = {};
  try {
    for (const g of groups) {
      console.log(g.title);
      for (const [key, label] of g.fields) {
        let cur = detected[key] || '';
        if (key === 'peKey' && !cur && creds.apiKey && creds.peBase === creds.baseUrl) {
          cur = creds.apiKey;
        }
        const shown = SECRET_FIELDS.includes(key) ? maskSecret(cur) : (cur || '(empty)');
        const ans = (await askLine(rl, `  ${label} [${shown}]: `)).trim();
        if (ans === '-') creds[key] = '';
        else if (ans === '') creds[key] = cur;
        else creds[key] = ans;
      }
      console.log('');
    }
  } finally {
    rl.close();
  }
  return creds;
}

async function getPasswordInteractive(confirmNeeded = true) {
  const envPw = process.env.SLD_VAULT_PASSWORD;
  if (envPw) return envPw;

  while (true) {
    const pw1 = await askPassword('Company unlock password: ');
    if (!pw1) {
      console.error('Password cannot be empty.');
      continue;
    }
    if (pw1.length < 8) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ok = (await askLine(rl, 'Warning: password is under 8 characters. Use it anyway? (y/N): ')).trim().toLowerCase();
      rl.close();
      if (ok !== 'y' && ok !== 'yes') continue;
    }
    if (!confirmNeeded) return pw1;
    const pw2 = await askPassword('Confirm unlock password: ');
    if (pw1 !== pw2) {
      console.error('Passwords do not match. Try again.\n');
      continue;
    }
    return pw1;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node app/pack-vault.js [--verify] [--from-json <file>] [--out <file>]');
    return;
  }

  if (opts.verify) {
    const vault = readVaultFile(opts.out);
    if (!vault) {
      console.error(`Vault file not found: ${opts.out}`);
      process.exit(1);
    }
    const pw = process.env.SLD_VAULT_PASSWORD || await askPassword('Company unlock password: ');
    const creds = await decryptVault(vault, pw);
    console.log(`\nVerified OK (updatedAt: ${vault.updatedAt || 'unknown'})`);
    printSummary(creds, opts.out);
    return;
  }

  let creds;
  if (opts.fromJson) {
    const raw = readJsonSafe(opts.fromJson);
    if (!raw || typeof raw !== 'object') {
      console.error(`Could not read JSON file: ${opts.fromJson}`);
      process.exit(1);
    }
    creds = {};
    for (const k of VAULT_FIELDS) {
      if (typeof raw[k] === 'string' && raw[k].trim()) creds[k] = raw[k].trim();
    }
  } else {
    creds = await promptCredentials(discoverDefaults());
  }

  const password = await getPasswordInteractive(!opts.fromJson);
  const vaultObj = await encryptVault(creds, password);
  writeVaultFile(opts.out, vaultObj);

  const check = await decryptVault(readVaultFile(opts.out), password);
  console.log('\nVault packed and verified successfully.');
  printSummary(check, opts.out);

  if (path.resolve(opts.out) === path.resolve(DEFAULT_OUT)) {
    console.log('\nNext steps to distribute to users:');
    console.log('  git add app/credentials.vault.json');
    console.log('  git commit -m "Update company credentials vault"');
    console.log('  git push');
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
