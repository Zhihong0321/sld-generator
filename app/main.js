// SLD Studio - Electron main process.
// Bridges the renderer to the Python engine (`python -m sldgen ...`) and to the LLM.
// Rule: every handler returns a result object; nothing throws to the UI, and a problem
// is reported next to the output instead of hiding it.

const { app, BrowserWindow, ipcMain, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { Updater, REPO_URL } = require('./updater');
const { InvoiceApi } = require('./invoices');
const pe = require('./pe');
const { SettingsStore, FIELDS, DEFAULTS } = require('./settings-store');
const { VaultManager, VAULT_FIELDS } = require('./vault');
const { UsageTracker } = require('./usage');

const ROOT = path.resolve(__dirname, '..');            // repo root (holds sldgen/, library/, projects/, output/)
const PROJECTS = path.join(ROOT, 'projects');
const OUTPUT = path.join(ROOT, 'output');
const TEMPLATE = path.join(ROOT, 'templates', 'project.json');
const VAULT_FILE = path.join(__dirname, 'credentials.vault.json');
const VAULT = 'D:\\Tools\\my-vault\\vault.json';
const VAULT_ENTRY = 'VECTIDE_DEEPSEEK_KEY';
const DEFAULT_MODELS = ['gpt-6.1-terra'];
const PE_VAULT_ENTRY = 'LINGSUAN_API_KEY';   // optional fallback for the PE drawing AI key

// ---------- settings ----------

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function vaultLlm(name = VAULT_ENTRY) {
  const v = readJson(VAULT, null);
  const find = (x) => {
    if (Array.isArray(x)) { for (const y of x) { const r = find(y); if (r) return r; } }
    else if (x && typeof x === 'object') {
      if (x.name === name) return x;
      for (const y of Object.values(x)) { const r = find(y); if (r) return r; }
    }
    return null;
  };
  const e = v ? find(v) : null;
  return e ? { baseUrl: String(e.baseUrl || ''), apiKey: String(e.secret || '') } : { baseUrl: '', apiKey: '' };
}

// One store, loaded once at start (see settings-store.js).
// Precedence: manual override in settings.json > unlocked company vault > DEFAULTS.
let store = null;
let vaultMgr = null;

function getVault() {
  if (!vaultMgr) {
    vaultMgr = new VaultManager({ vaultFile: VAULT_FILE, userDataDir: app.getPath('userData'), safeStorage });
  }
  return vaultMgr;
}

function getStore() {
  if (!store) {
    store = new SettingsStore(app.getPath('userData'));
    // First run on a PC with the legacy local vault (when no bundled company vault exists):
    // fill keys that were never set, once. Never shadow the bundled company vault.
    if (!fs.existsSync(VAULT_FILE)) {
      store.seed({ apiKey: vaultLlm().apiKey, peKey: vaultLlm(PE_VAULT_ENTRY).apiKey });
    }
  }
  return store;
}

function drawingNames() {
  const { drawn_by, approved_by } = getStore().raw();
  return { drawn_by, approved_by };
}

function getSettings() {
  const raw = getStore().raw();
  const v = vaultMgr ? vaultMgr.getCredentials() : {};
  const out = {};
  for (const k of FIELDS) {
    if (typeof v[k] === 'string' && v[k].trim() !== '') out[k] = v[k].trim();
    else if (typeof raw[k] === 'string' && raw[k].trim() !== '') out[k] = raw[k].trim();
    else out[k] = DEFAULTS[k];
  }
  out.uploaderName = out.uploaderName || require('os').userInfo().username || 'SLD Studio';
  return out;
}

let usage = null;
function getUsage() {
  if (!usage) {
    let ver = '';
    try { ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || ''; } catch { /* ignore */ }
    usage = new UsageTracker({
      getConfig: () => { const s = getSettings(); return { base: s.eapiBase, key: s.eapiKey, userName: s.uploaderName }; },
      userDataDir: app.getPath('userData'),
      appVersion: ver,
    });
  }
  return usage;
}

// ---------- python engine ----------
function runSldgen(args) {
  const { python } = getSettings();
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn(python, ['-m', 'sldgen', ...args], {
        cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, windowsHide: true,
      });
    } catch (e) {
      return resolve({ code: -1, data: null, stderr: String(e) });
    }
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: -1, data: null, stderr: `Cannot start "${python}": ${e.message}` }));
    child.on('close', (code) => {
      let data = null;
      try { data = JSON.parse(out); } catch { /* keep raw text */ }
      resolve({ code, data, stdout: out, stderr: err });
    });
  });
}

// ---------- project file ----------
const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
const str = (v) => (v == null ? '' : String(v).trim());

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function safeName(s) { return str(s).replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-'); }

function evenSplit(total, mppts) {
  const n = Math.max(1, Math.floor(total)), m = Math.max(1, Math.min(Math.floor(mppts) || 1, n));
  const base = Math.floor(n / m), extra = n % m;
  return Array.from({ length: m }, (_, i) => base + (i < extra ? 1 : 0));
}

function buildProject(form, library) {
  const p = readJson(TEMPLATE, {});
  const f = form || {};
  const inv = (library?.inverter || {})[str(f.inverter).toLowerCase()] || {};
  p.project = p.project || {};
  Object.assign(p.project, {
    account_holder: str(f.account_holder), address: str(f.address), tnb_account_no: str(f.tnb_account_no),
    drawing_no: safeName(f.drawing_no) || `ATAP-SLD-${stamp()}`, revision: str(f.revision) || '01',
    date: new Date().toISOString().slice(0, 10), drawn_by: str(f.drawn_by), approved_by: str(f.approved_by),
  });
  p.supply = { phase: Number(f.phase) === 1 ? 1 : 3 };
  p.pv_module = str(f.module);
  p.inverter = str(f.inverter);
  let counts = str(f.strings).split(/[,\s+]+/).map((x) => parseInt(x, 10)).filter((x) => x > 0);
  const qty = num(f.qty, 0);
  if (!counts.length) counts = evenSplit(qty, inv.mppt_count || 2);
  p.array = { strings: counts.map((n, i) => ({ mppt: i + 1, modules: n })) };
  p.cables = { dc_length_m: num(f.dc_length_m, 20), ac_length_m: num(f.ac_length_m, 15) };
  p.overrides = p.overrides || {};
  if (num(f.ac_mcb_a, 0) > 0) p.overrides.ac_mcb_a = num(f.ac_mcb_a, 0);   // blank = engine calculates the MCB
  p.pcc = p.pcc || {};
  p.pcc.main_switch_a = num(f.main_switch_a, 63);
  p.pcc.main_rcd_a = num(f.main_rcd_a, 63);
  p.pcc.main_rcd_ma = num(f.main_rcd_ma, 100);
  p.people = p.people || {};
  for (const k of ['qp_name', 'qp_cert_no', 'rpvsp', 'cp_name', 'cp_category', 'cp_cert_no', 'contractor_reg_no']) {
    p.people[k] = str(f[k]);
  }
  const notes = [];
  if (!str(f.strings)) notes.push(`String layout not given: split ${qty} modules as ${counts.join(' + ')} (one string per MPPT).`);
  if (str(f.dc_length_m) === '') notes.push('DC run length not given: used 20 m.');
  if (str(f.ac_length_m) === '') notes.push('AC run length not given: used 15 m.');
  const total = counts.reduce((a, b) => a + b, 0);
  if (qty && total !== qty) notes.push(`String layout has ${total} modules but quantity says ${qty}; the drawing uses the string layout (${total}).`);
  return { project: p, notes };
}

// Keep earlier revisions: if this drawing no + revision already exists, move to the next free revision.
function freeRevision(dn, rev) {
  let r = rev, bumped = false;
  const exists = (x) => fs.existsSync(path.join(PROJECTS, `${dn}_Rev${x}.json`)) ||
    fs.existsSync(path.join(OUTPUT, dn, `${dn}_Rev${x}.svg`));
  while (exists(r)) {
    const n = parseInt(r, 10);
    r = String((Number.isFinite(n) ? n : 0) + 1).padStart(Math.max(2, r.length), '0');
    bumped = true;
  }
  return { rev: r, bumped };
}

// ---------- IPC ----------
ipcMain.handle('library', async () => {
  const r = await runSldgen(['library', '--json']);
  return r.data ? { ok: true, library: r.data } : { ok: false, error: r.stderr || r.stdout || 'library read failed', library: { pv_module: {}, inverter: {} } };
});

ipcMain.handle('generate', async (_e, form) => {
  const log = [];
  try {
    const lib = (await runSldgen(['library', '--json'])).data || {};
    const { project, notes } = buildProject(form, lib);
    const dn = project.project.drawing_no;
    const { rev, bumped } = freeRevision(dn, project.project.revision);
    if (bumped) notes.push(`Rev ${project.project.revision} of ${dn} already exists, so this one is saved as Rev ${rev}.`);
    project.project.revision = rev;
    fs.mkdirSync(PROJECTS, { recursive: true });
    const projFile = path.join(PROJECTS, `${dn}_Rev${rev}.json`);
    fs.writeFileSync(projFile, JSON.stringify(project, null, 2) + '\n', 'utf8');

    const check = await runSldgen(['check', projFile, '--json']);
    const checkResult = check.data?.result || 'error';
    if (checkResult === 'incomplete') {
      getUsage().record({
        action: 'sld_generate',
        invoice_number: str(form?.invoice_number) || null,
        drawing_no: dn,
        revision: rev,
        result: 'incomplete',
        module_count: num(form?.qty, null),
        meta: { phase: num(form?.phase, null), module: str(form?.module), inverter: str(form?.inverter), force: Boolean(form?.force) },
      });
      return { ok: false, result: 'incomplete', problems: check.data.problems || [], notes, projectFile: projFile };
    }
    // Always produce a drawing. A failed design check gives a watermarked
    // "DESIGN CHECK FAILED" draft with the errors listed, never no output.
    const args = ['build', projFile, '--json'];
    if (checkResult !== 'passed') args.push('--force');
    const build = await runSldgen(args);
    const data = build.data || {};
    if (!build.data) log.push(build.stderr || build.stdout || `build exited with code ${build.code}`);
    const record = {
      drawing_no: dn, revision: rev, created: new Date().toISOString(),
      result: data.result || 'error', summary: data.summary || check.data?.summary || null,
      issues: data.issues || check.data?.issues || [], files: data.files || {}, notes,
      error: data.error || null, customer: project.project.account_holder, project_file: projFile,
      invoice_number: str(form?.invoice_number) || null,
    };
    try {
      const outDir = path.join(OUTPUT, dn);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `${dn}_Rev${rev}_job.json`), JSON.stringify(record, null, 2), 'utf8');
    } catch (e) { log.push(`Could not save job record: ${e.message}`); }
    getUsage().record({
      action: 'sld_generate',
      invoice_number: record.invoice_number,
      drawing_no: dn,
      revision: rev,
      result: record.result,
      kwp: record.summary?.p_dc_kwp,
      kwac: record.summary?.p_ac_kw,
      module_count: num(form?.qty, null),
      meta: { phase: num(form?.phase, null), module: str(form?.module), inverter: str(form?.inverter), force: Boolean(form?.force) },
    });
    return { ok: true, ...record, log };
  } catch (e) {
    getUsage().record({ action: 'sld_generate', invoice_number: str(form?.invoice_number) || null, result: 'error', module_count: num(form?.qty, null) });
    return { ok: false, result: 'error', error: String(e?.message || e), log };
  }
});

ipcMain.handle('history', async () => {
  const items = [];
  let dirs = [];
  try { dirs = fs.readdirSync(OUTPUT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return items; }
  for (const d of dirs) {
    const dir = path.join(OUTPUT, d.name);
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const svg of files.filter((f) => f.toLowerCase().endsWith('.svg'))) {
      const stem = svg.slice(0, -4);
      const has = (suffix) => (files.includes(stem + suffix) ? path.join(dir, stem + suffix) : null);
      const job = readJson(path.join(dir, `${stem}_job.json`), null);
      const m = stem.match(/^(.*)_Rev(.+)$/);
      let mtime = 0;
      try { mtime = fs.statSync(path.join(dir, svg)).mtimeMs; } catch { /* ignore */ }
      let projectFile = job?.project_file && fs.existsSync(job.project_file) ? job.project_file : null;
      if (!projectFile) {
        const guess = [path.join(PROJECTS, `${stem}.json`), path.join(PROJECTS, `${d.name}.json`),
          path.join(ROOT, 'examples', `${d.name}.json`)].find((x) => fs.existsSync(x));
        projectFile = guess || null;
      }
      const proj = projectFile ? readJson(projectFile, null) : null;
      items.push({
        folder: dir, stem, drawing_no: m ? m[1] : stem, revision: m ? m[2] : '',
        customer: job?.customer ?? proj?.project?.account_holder ?? '',
        result: job?.result || null, summary: job?.summary || null, issues: job?.issues || [], notes: job?.notes || [],
        invoice_number: job?.invoice_number || null,
        created: job?.created || (mtime ? new Date(mtime).toISOString() : ''), mtime,
        files: { svg: path.join(dir, svg), pdf: has('.pdf'), png: has('_preview.png'), report: has('_design-report.md') },
        project_file: projectFile,
      });
    }
  }
  items.sort((a, b) => b.mtime - a.mtime);
  return items;
});

ipcMain.handle('load-project', async (_e, file) => {
  const p = readJson(file, null);
  return p ? { ok: true, project: p } : { ok: false, error: `Cannot read ${file}` };
});

ipcMain.handle('open-path', async (_e, p) => {
  if (!p || !fs.existsSync(p)) return { ok: false, error: `Not found: ${p}` };
  const err = await shell.openPath(p);
  return { ok: !err, error: err || null };
});
ipcMain.handle('show-in-folder', async (_e, p) => { if (p) shell.showItemInFolder(p); return { ok: true }; });
ipcMain.handle('read-text', async (_e, p) => {
  try { return { ok: true, text: fs.readFileSync(p, 'utf8') }; } catch (e) { return { ok: false, error: e.message, text: '' }; }
});

ipcMain.handle('settings:get', async () => {
  const raw = getStore().raw();
  const overrides = {};
  for (const k of VAULT_FIELDS) {
    overrides[k] = typeof raw[k] === 'string' ? raw[k] : '';
  }
  const hasOverrides = VAULT_FIELDS.some((k) => Boolean(overrides[k]));
  const general = {
    ...drawingNames(),
    python: typeof raw.python === 'string' && raw.python.trim() ? raw.python.trim() : DEFAULTS.python,
    uploaderName: typeof raw.uploaderName === 'string' ? raw.uploaderName : '',
  };
  return {
    general,
    overrides,
    defaults: DEFAULTS,
    hasOverrides,
    file: getStore().file,
    problem: getStore().problem,
    vault: getVault().status(),
  };
});
ipcMain.handle('settings:save', async (_e, patch) => getStore().set(patch || {}));
ipcMain.handle('settings:clearOverrides', async () => getStore().clearKeys(VAULT_FIELDS));
ipcMain.handle('vault:status', async () => getVault().status());
ipcMain.handle('vault:unlock', async (_e, a) => {
  const r = await getVault().unlock(a?.password || '', { remember: a?.remember !== false });
  if (r.ok) {
    getStore().clearKeys(VAULT_FIELDS);
    if (typeof a?.userName === 'string' && a.userName.trim()) {
      getStore().set({ uploaderName: a.userName.trim() });
    }
    getUsage().flush().catch(() => {});
  }
  return r;
});
ipcMain.handle('vault:lock', async () => getVault().lock());
ipcMain.handle('usage:summary', async (_e, a) => {
  if (!getSettings().eapiKey && getVault().isLocked()) {
    return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
  }
  await getUsage().flush().catch(() => {});
  return getUsage().fetchSummary({ days: a?.days ?? 30 });
});

// ---------- invoices (e-api) ----------
const invoices = new InvoiceApi(() => { const s = getSettings(); return { base: s.eapiBase, key: s.eapiKey }; });

const norm = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function pickNumber(obj, keys) {
  for (const k of keys) { const n = Number(obj?.[k]); if (Number.isFinite(n) && n > 0) return n; }
  return null;
}

const productText = (p) => [p?.name, p?.description, p?.label, p?.pdf_product].filter(Boolean).join(' ');
const brandToken = (b) => norm(String(b || '').split(/\s+/)[0]);   // "Jinko Solar" -> "jinko"
const seriesToken = (m) => norm(String(m || '').split(/[-\s]/)[0]);  // "R6-8K-T2" -> "r6"

// Score library entries against one ERP product. Returns the single best key, or the tie.
function matchProduct(text, lib, scoreFn) {
  const hay = norm(text);
  const scored = Object.entries(lib || {}).map(([k, e]) => {
    let sc = norm(e.model).length >= 6 && hay.includes(norm(e.model)) ? 100 : 0;  // exact model code
    sc += scoreFn(e, hay);
    return [k, sc];
  }).filter(([, sc]) => sc > 0).sort((a, b) => b[1] - a[1]);
  if (!scored.length) return { key: null, ties: [] };
  const top = scored.filter(([, sc]) => sc === scored[0][1]).map(([k]) => k);
  return { key: top.length === 1 ? top[0] : null, ties: top, score: scored[0][1] };
}

function invoiceToForm(d, lib) {
  const inv = d.invoice || {}, pkg = d.package || {}, seda = d.seda || {}, notes = [];
  const products = Array.isArray(d.products) ? d.products : [];
  const form = {
    account_holder: d.customer?.name || '', address: seda.installation_address || inv.address || '',
    tnb_account_no: seda.tnb_account_no || '', drawing_no: `SLD-${inv.invoice_number}`, revision: '01',
  };
  const pkgText = [pkg.package_name, pkg.invoice_desc, ...(d.items || []).map((i) => i?.description)].filter(Boolean).join('\n');

  // phase: SEDA form first, then "[3P]"/"[1P]" tags in the package or product names
  const allText = pkgText + ' ' + products.map(productText).join(' ');
  const ph = Number(seda.phase_type);
  if (ph === 1 || ph === 3) form.phase = ph;
  else if (/\[\s*3\s*P\s*\]|three[\s-]*phase|3[\s-]*phase/i.test(allText)) form.phase = 3;
  else if (/\[\s*1\s*P\s*\]|single[\s-]*phase|1[\s-]*phase/i.test(allText)) form.phase = 1;

  // panels
  const qty = pickNumber(pkg, ['panel_qty']) ?? pickNumber(inv, ['panel_qty']) ?? (Number((pkgText.match(/(\d+)\s*X\s*\d{3}\s*W/i) || [])[1]) || null);
  if (qty) form.qty = qty; else notes.push('Panel quantity is not on the invoice or package: enter it.');
  const panelProd = products.find((p) => p.bubble_id && p.bubble_id === pkg.panel) || products.find((p) => Number(p.solar_output_rating) > 0);
  const watt = Number(panelProd?.solar_output_rating) || pickNumber(inv, ['panel_rating']) || Number((pkgText.match(/(\d{3})\s*W\b/i) || [])[1]) || null;
  const panelText = panelProd ? productText(panelProd) : pkgText;
  const pm = matchProduct(panelText, lib.pv_module, (e, hay) =>
    (watt && Number(e.wattage_wp) === watt ? 10 : 0) + (watt && Number(e.wattage_wp) === watt && hay.includes(brandToken(e.brand)) ? 5 : 0));
  if (pm.key && (pm.score >= 15 || pm.score >= 100)) form.module = pm.key;
  else if (pm.key && pm.score >= 10) { form.module = pm.key; notes.push(`Panel chosen by wattage only (${watt} W): check the model.`); }
  else notes.push(`Panel "${(panelProd?.name || '').trim() || (watt ? watt + ' W' : 'unknown')}" is not in the SLD library: add it, or pick the closest.`);

  // inverter(s)
  const invIds = [pkg.inverter_1, pkg.inverter_2, pkg.inverter_3, pkg.inverter_4].filter(Boolean);
  let invProds = products.filter((p) => invIds.includes(p.bubble_id));
  if (!invProds.length) invProds = products.filter((p) => /inverter/i.test(productText(p)));
  if (invIds.length > 1) notes.push(`The package has ${invIds.length} inverters; this SLD draws one. Check the drawing.`);
  const invProd = invProds[0];
  const invText = invProd ? productText(invProd) : pkgText;
  const kw = Number((invText.match(/(\d+(?:\.\d+)?)\s*k\s*(?:w|tl)/i) || [])[1]) || null;
  // An inverter matches only when brand, series (e.g. R6 vs R5 vs H2) and kW all agree and
  // the phase does not conflict; a near miss is reported, never substituted.
  const im = matchProduct(invText, lib.inverter, (e, hay) => {
    const brandOk = hay.includes(brandToken(e.brand));
    const seriesOk = seriesToken(e.model) && hay.includes(seriesToken(e.model));
    const kwOk = kw && Number(e.rated_ac_kw) === kw;
    const phaseOk = !form.phase || Number(e.phase) === form.phase;
    return brandOk && seriesOk && kwOk && phaseOk ? 15 : 0;
  });
  if (im.key && im.score >= 15) {
    form.inverter = im.key;
    if (!form.phase) form.phase = Number(lib.inverter[im.key].phase) === 1 ? 1 : 3;
  } else notes.push(im.ties.length > 1 ? `Inverter "${(invProd?.name || '').trim()}" matches several library entries (${im.ties.join(', ')}): pick one.`
    : `Inverter "${(invProd?.name || '').trim() || 'unknown'}" is not in the SLD library: add it, or pick the closest.`);
  if (form.inverter && form.phase && Number(lib.inverter[form.inverter].phase) !== form.phase) {
    notes.push(`Supply on the SEDA form is ${form.phase}-phase but the inverter is ${lib.inverter[form.inverter].phase}-phase: check.`);
  }
  if (!form.account_holder) notes.push('Customer name is missing from the invoice record: type it as on the TNB bill.');
  const missing = ['module', 'qty', 'inverter'].filter((k) => !form[k]);
  return { form, notes, missing, complete: missing.length === 0 };
}

ipcMain.handle('inv:search', (_e, args) => {
  if (!getSettings().eapiKey && getVault().isLocked()) {
    return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
  }
  return invoices.search(args || {});
});
ipcMain.handle('inv:upload', async (_e, a) => {
  if (!getSettings().eapiKey && getVault().isLocked()) {
    return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
  }
  const res = await invoices.uploadSld({ ...(a || {}), uploader: getSettings().uploaderName });
  getUsage().record({
    action: 'sld_upload',
    invoice_number: a?.invoiceNumber || null,
    result: res?.ok ? 'ok' : 'error',
    meta: { kind: a?.kind || null },
  });
  return res;
});
ipcMain.handle('inv:detail', async (_e, id, hint) => {
  if (!getSettings().eapiKey && getVault().isLocked()) {
    return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
  }
  const d = await invoices.detail(id, hint || {});
  if (!d.ok) return d;
  const lib = (await runSldgen(['library', '--json'])).data || {};
  return { ...d, sld: invoiceToForm(d, lib) };
});

// ---------- LLM intake ----------
function libraryForPrompt(lib) {
  const mods = Object.entries(lib?.pv_module || {}).map(([k, e]) => `${k}: ${e.brand} ${e.model} ${e.wattage_wp} Wp`);
  const invs = Object.entries(lib?.inverter || {}).map(([k, e]) =>
    `${k}: ${e.brand} ${e.model} ${e.phase}-phase ${e.rated_ac_kw} kW, ${e.mppt_count} MPPT`);
  return `PV MODULES (key: description)\n${mods.join('\n')}\n\nINVERTERS (key: description)\n${invs.join('\n')}`;
}

const SYSTEM_PROMPT = `You read job details for a Malaysian Solar ATAP residential solar PV installation
(WhatsApp messages, quotations, TNB bill text, notes) and return ONLY a JSON object with these keys.
Use null for anything the text does not state. Never guess names, addresses, account numbers or
certificate numbers. Never compute breaker, RCD, isolator, SPD, fuse or cable ratings.

{
  "phase": 1 | 3 | null,                 // single-phase 230 V = 1, three-phase 400 V = 3
  "module": "<library key>" | null,      // ONLY a key from the library list below
  "qty": <number of panels> | null,
  "inverter": "<library key>" | null,    // ONLY a key from the library list below, exact size
  "strings": "9,8" | null,               // modules per string, MPPT order, only if the text states it
  "dc_length_m": number | null, "ac_length_m": number | null,
  "main_switch_a": number | null, "main_rcd_a": number | null, "main_rcd_ma": number | null,
  "account_holder": string | null, "address": string | null, "tnb_account_no": string | null,
  "drawing_no": string | null, "drawn_by": string | null,
  "qp_name": string | null, "qp_cert_no": string | null, "rpvsp": string | null,
  "cp_name": string | null, "cp_category": string | null, "cp_cert_no": string | null,
  "contractor_reg_no": string | null,
  "unmatched": [string],   // panel/inverter models mentioned that are NOT in the library, or ambiguous ones
  "notes": [string]        // short notes: assumptions made, e.g. "assumed SAJ R6-10K-T2 from '10kW SAJ'"
}

If a model in the text is close to a library entry but not certain, still fill the key and add a note.
If the inverter phase contradicts the stated supply, keep the stated supply and add a note.`;

function extractJson(text) {
  const t = String(text || '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
  return null;
}

ipcMain.handle('llm:parse', async (_e, text) => {
  const s = getSettings();
  if (!s.apiKey) {
    if (getVault().isLocked()) return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
    return { ok: false, error: 'No AI API key: type it in Settings → AI → API key.' };
  }
  const lib = (await runSldgen(['library', '--json'])).data || {};
  const models = s.model ? [s.model] : DEFAULT_MODELS;
  const errors = [];
  for (const model of models) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 90000);
      const r = await fetch(s.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', signal: ctrl.signal,
        headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'sld-studio' },
        body: JSON.stringify({
          model, temperature: 0, response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT + '\n\n' + libraryForPrompt(lib) },
            { role: 'user', content: String(text || '') },
          ],
        }),
      });
      clearTimeout(timer);
      const body = await r.text();
      if (!r.ok) { errors.push(`${model}: HTTP ${r.status} ${body.slice(0, 160)}`); continue; }
      const parsed = JSON.parse(body);
      const content = parsed?.choices?.[0]?.message?.content;
      const fields = extractJson(content);
      if (!fields) { errors.push(`${model}: reply was not JSON`); continue; }
      // Drop keys that are not in the library instead of passing them on.
      const notes = Array.isArray(fields.notes) ? fields.notes.map(String) : [];
      for (const [k, kind] of [['module', 'pv_module'], ['inverter', 'inverter']]) {
        if (fields[k] && !(lib?.[kind] || {})[String(fields[k]).toLowerCase()]) {
          notes.push(`AI suggested ${k} "${fields[k]}", which is not in the library; left blank.`);
          fields[k] = null;
        }
      }
      getUsage().record({ action: 'ai_parse', result: 'ok', model, tokens: parsed?.usage?.total_tokens ?? null });
      return { ok: true, model, fields, notes, unmatched: Array.isArray(fields.unmatched) ? fields.unmatched.map(String) : [] };
    } catch (e) {
      errors.push(`${model}: ${e.name === 'AbortError' ? 'timed out' : e.message}`);
    }
  }
  getUsage().record({ action: 'ai_parse', result: 'error', model: models[0] });
  return { ok: false, error: errors.join(' | ') };
});

// ---------- OTA update from GitHub ----------
const updater = new Updater(ROOT);
let mainWin = null;
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;

function sendUpdate(payload) {
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:status', payload); } catch { /* window gone */ }
}

async function checkForUpdate() {
  const r = await updater.check();
  sendUpdate({ type: 'check', ...r });
  return r;
}

ipcMain.handle('update:check', () => checkForUpdate());
ipcMain.handle('update:apply', async () => {
  const r = await updater.apply((msg) => sendUpdate({ type: 'progress', msg }));
  sendUpdate({ type: 'applied', ...r });
  return r;
});
ipcMain.handle('update:restart', () => {
  app.releaseSingleInstanceLock();
  app.relaunch();
  app.exit(0);
});
ipcMain.handle('app:version', async () => {
  const v = await updater.localVersion();
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); } catch { /* ignore */ }
  return { version: pkg.version || '', sha: v.sha, mode: v.mode, repo: REPO_URL, root: ROOT, last: updater.last };
});
ipcMain.handle('open-external', (_e, url) => { if (/^https:\/\/github\.com\//.test(String(url))) shell.openExternal(url); });
const FILE_HOSTS = /^https:\/\/([a-z0-9-]+\.r2\.dev|admin\.atap\.solar|[a-z0-9-]+\.cdn\.bubble\.io)\//i;
ipcMain.handle('open-file-url', (_e, url) => {
  const u = String(url || '');
  if (!FILE_HOSTS.test(u)) return { ok: false, error: `Not an attachment link: ${u}` };
  shell.openExternal(u); return { ok: true };
});

// ---------- PE drawing (module layout plan) ----------
const peImages = new Map();   // url -> data URI, so a rebuild or a second trace does not download again

async function peImage(url) {
  const u = String(url || '');
  if (!FILE_HOSTS.test(u)) return { ok: false, error: `Not an attachment link: ${u}` };
  if (peImages.has(u)) return { ok: true, dataUri: peImages.get(u) };
  const r = await pe.fetchImage(u);
  if (r.ok) { peImages.set(u, r.dataUri); if (peImages.size > 40) peImages.delete(peImages.keys().next().value); }
  return r;
}

const peName = (inv) => `PE-${String(inv || 'NO-INVOICE').replace(/[\\/:*?"<>|\s]+/g, '-')}`;
const peFile = (inv) => path.join(PROJECTS, `${peName(inv)}.json`);

async function peBuild(file) {
  const r = await runSldgen(['pe', file, '--json']);
  const d = r.data || {};
  if (!r.data) return { ok: false, error: r.stderr || r.stdout || `sldgen pe exited with code ${r.code}`, projectFile: file };
  return { ok: true, result: d.result, modules: d.modules, kwp: d.kwp, roof_type: d.roof_type, problems: d.problems || [],
    files: d.files || {}, export_error: d.export_error || null, projectFile: file };
}

ipcMain.handle('pe:image', (_e, url) => peImage(url));

ipcMain.handle('pe:local', async (_e, inv) => {
  const file = peFile(inv);
  const p = readJson(file, null);
  if (!p) return { ok: true, exists: false };
  const dn = p.project?.drawing_no || peName(inv), rev = String(p.project?.revision || '');
  const base = path.join(OUTPUT, dn, `${dn}_PE${rev ? '_Rev' + rev : ''}`);
  const has = (x) => (fs.existsSync(x) ? x : null);
  return { ok: true, exists: true, projectFile: file, roof_type: p.roof_type, rotate: p.layout?.rotate ?? 90,
    source: p.source || null, modules: (p.layout?.modules || []).length,
    files: { pdf: has(base + '.pdf'), png: has(base + '_preview.png'), svg: has(base + '.svg') } };
});

// a: { invoiceNumber, url, clientName, address, module, expected, roofType, rotate }
ipcMain.handle('pe:trace', async (_e, a) => {
  try {
    const s = getSettings();
    if (!s.peKey && getVault().isLocked()) {
      return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
    }
    const img = await peImage(a?.url);
    if (!img.ok) return { ok: false, error: img.error };
    const t = await pe.traceImage(img.dataUri, { base: s.peBase, model: s.peModel, key: s.peKey, effort: s.peEffort });
    if (!t.ok) {
      getUsage().record({ action: 'pe_trace', invoice_number: a?.invoiceNumber || null, drawing_no: peName(a?.invoiceNumber), result: 'error', model: s.peModel });
      return { ok: false, error: t.error, raw: t.raw };
    }
    const conv = pe.traceToLayout(t.trace);
    const aiRoof = ['tile', 'metal_deck'].includes(t.trace.roof_type) ? t.trace.roof_type : '';
    const file = pe.writePeProject(PROJECTS, { ...drawingNames(),
      invoiceNumber: a.invoiceNumber, clientName: a.clientName, address: a.address, module: a.module,
      expected: a.expected ?? null, roofType: a.roofType || aiRoof || 'tile', rotate: a.rotate,
      layout: conv.count ? conv.layout : null,   // nothing traced: keep any earlier layout, still build the sheet
      source: { url: a.url, model: t.model, traced: new Date().toISOString(), modules: conv.count,
        stated_module_count: t.trace.stated_module_count ?? null, roof_type_ai: t.trace.roof_type || null },
    });
    const b = await peBuild(file);
    getUsage().record({
      action: 'pe_trace',
      invoice_number: a?.invoiceNumber || null,
      drawing_no: peName(a?.invoiceNumber),
      result: b.ok ? (b.result || 'ok') : 'error',
      kwp: b.kwp,
      module_count: b.modules,
      model: t.model,
      tokens: t.tokens,
      meta: { roof_type: b.roof_type, seconds: t.seconds },
    });
    const notes = [...conv.notes, ...(Array.isArray(t.trace.notes) ? t.trace.notes.map(String) : [])];
    const stated = Number(t.trace.stated_module_count);
    if (Number.isFinite(stated) && stated > 0 && stated !== conv.count) {
      notes.unshift(`The PV drawing says ${stated} modules but the AI traced ${conv.count}. Check the layout.`);
    }
    if (!conv.count) notes.unshift('No modules detected: any earlier layout was kept. Check the PV image and trace again.');
    if (!a.roofType && !aiRoof) notes.push('The AI could not tell the roof type: drawn as roof tile. Pick the right one and rebuild.');
    return { ...b, ai: { model: t.model, seconds: t.seconds, tokens: t.tokens, roof_type: t.trace.roof_type || null,
      stated_module_count: t.trace.stated_module_count ?? null }, notes };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// Send the current drawing and the engineer's comment to the AI, then build the next revision.
ipcMain.handle('pe:revise', async (_e, a) => {
  try {
    const comment = String(a?.comment || '').trim();
    if (!comment) return { ok: false, error: "Type the engineer's comment first." };
    const file = peFile(a?.invoiceNumber);
    const p = readJson(file, null);
    if (!p) return { ok: false, error: 'Trace the PV drawing first.' };
    const s = getSettings();
    if (!s.peKey && getVault().isLocked()) {
      return { ok: false, locked: true, error: 'Credentials are locked. Enter the company password to unlock.' };
    }
    const dn = p.project?.drawing_no || peName(a.invoiceNumber), rev = String(p.project?.revision || '');
    const rotate = Number(p.layout?.rotate) || 0;
    const missing = [];
    const img = await peImage(p.source?.url || a.url);
    if (!img.ok) missing.push(`The roof picture was not sent to the AI (${img.error}).`);
    let drawing = null;
    try {
      drawing = 'data:image/png;base64,' + fs.readFileSync(path.join(OUTPUT, dn, `${dn}_PE${rev ? '_Rev' + rev : ''}_preview.png`)).toString('base64');
    } catch { missing.push('No preview of the current drawing on this PC: the AI got the panel positions only.'); }
    const t = await pe.reviseDrawing({ layout: p.layout, roofType: p.roof_type, rotate, comment,
      photo: img.ok ? img.dataUri : null, drawing }, { base: s.peBase, model: s.peModel, key: s.peKey, effort: s.peEffort });
    if (!t.ok) {
      getUsage().record({ action: 'pe_trace', invoice_number: a.invoiceNumber, drawing_no: peName(a.invoiceNumber), result: 'error', model: s.peModel });
      return { ok: false, error: t.error, raw: t.raw };
    }
    const conv = pe.traceToLayout(t.trace);
    let layout = conv.count ? conv.layout : null;
    if (layout && conv.noOutline) {   // keep the roof outline the drawing already had
      layout = { ...layout, outlines: [...(p.layout?.outlines || []).filter((o) => o?.points), ...layout.outlines] };
    }
    const next = Number.isFinite(Number(rev)) ? String(Number(rev) + 1).padStart(2, '0') : '01';
    const turn = [90, 180, 270].includes(Number(t.trace.turn)) ? Number(t.trace.turn) : 0;
    const aiRoof = ['tile', 'metal_deck'].includes(t.trace.roof_type) ? t.trace.roof_type : '';
    const aiNotes = Array.isArray(t.trace.notes) ? t.trace.notes.map(String) : [];
    pe.writePeProject(PROJECTS, { ...drawingNames(),
      invoiceNumber: a.invoiceNumber, clientName: a.clientName, address: a.address, module: a.module,
      expected: a.expected ?? null, roofType: aiRoof || p.roof_type, rotate: (rotate + turn) % 360, layout, revision: next,
      comments: [...(Array.isArray(p.comments) ? p.comments : []), { revision: next, date: new Date().toISOString(), comment, notes: aiNotes }],
    });
    const b = await peBuild(file);
    getUsage().record({ action: 'pe_trace', invoice_number: a.invoiceNumber, drawing_no: peName(a.invoiceNumber),
      result: b.ok ? (b.result || 'ok') : 'error', kwp: b.kwp, module_count: b.modules, model: t.model, tokens: t.tokens,
      meta: { roof_type: b.roof_type, seconds: t.seconds, revision: next } });
    const notes = [`Revision ${next}, from the comment: ${comment}`, ...missing,
      // an outline kept from the earlier drawing is not "drawn without it"
      ...(conv.count ? conv.notes.filter((n) => !(conv.noOutline && layout.outlines.some((o) => o?.points) && n.startsWith('Roof outline')))
        : ['The AI returned no panels: the earlier layout was kept.']), ...aiNotes];
    return { ...b, revision: next, rotate: (rotate + turn) % 360, sourceUrl: p.source?.url,
      ai: { model: t.model, seconds: t.seconds, tokens: t.tokens }, notes };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// Rebuild without calling the AI again: change roof type and/or rotation.
ipcMain.handle('pe:build', async (_e, a) => {
  try {
    const file = peFile(a?.invoiceNumber);
    if (!fs.existsSync(file)) return { ok: false, error: 'Trace the PV drawing first.' };
    pe.writePeProject(PROJECTS, { ...drawingNames(), invoiceNumber: a.invoiceNumber, clientName: a.clientName, address: a.address,
      module: a.module, expected: a.expected ?? null, roofType: a.roofType, rotate: a.rotate });
    const res = await peBuild(file);
    getUsage().record({
      action: 'pe_build',
      invoice_number: a?.invoiceNumber || null,
      drawing_no: peName(a?.invoiceNumber),
      result: res.ok ? (res.result || 'ok') : 'error',
      kwp: res.kwp,
      module_count: res.modules,
      meta: { roof_type: res.roof_type },
    });
    return res;
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// ---------- window ----------
function createWindow() {
  const win = mainWin = new BrowserWindow({
    width: 1400, height: 900, minWidth: 1000, minHeight: 640,
    title: 'SLD Studio', backgroundColor: '#f4f5f7',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.once('did-finish-load', () => setTimeout(checkForUpdate, 3000));
}
setInterval(checkForUpdate, UPDATE_EVERY_MS);

if (process.platform === 'win32') app.setAppUserModelId('com.eternalgy.sldstudio');
// Only one SLD Studio window at a time, so two windows never write the settings at once.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); }
  });
  app.whenReady().then(async () => {
    getStore();
    await getVault().init();
    if (!getVault().isLocked() && getVault().status().unlocked) {
      getStore().clearKeys(VAULT_FIELDS);
    }
    getUsage().record({ action: 'app_open', result: 'ok' });
    createWindow();
  });
}
app.on('window-all-closed', () => app.quit());
