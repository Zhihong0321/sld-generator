// Offline-safe usage tracker for SLD Studio.
// Queues usage events locally in userDataDir/usage-queue.json and flushes them
// to e-api (/api/data/sld_studio_usage) whenever online and unlocked.

const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE_TABLE = 'sld_studio_usage';
const MAX_QUEUE = 200;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function aggregateUsage(rows, { days = 30, now = Date.now() } = {}) {
  const daysNum = Number(days) || 0;
  const cutoff = daysNum > 0 ? now - daysNum * 86400000 : 0;
  const filtered = (Array.isArray(rows) ? rows : []).filter((r) => {
    if (!r || typeof r !== 'object') return false;
    if (cutoff <= 0) return true;
    const t = Date.parse(r.created_at);
    return Number.isFinite(t) && t >= cutoff;
  });

  const totals = {
    events: 0,
    sld_generate: 0,
    sld_passed: 0,
    pe_trace: 0,
    pe_build: 0,
    ai_parse: 0,
    sld_upload: 0,
    app_open: 0,
    active_users: 0,
    total_kwp: 0,
    total_tokens: 0,
  };

  const userMap = new Map();

  for (const r of filtered) {
    totals.events += 1;
    const act = String(r.action || '');
    const res = String(r.result || '').toLowerCase();
    const kwp = Number(r.kwp);
    const tok = Number(r.tokens);
    const uname = String(r.user_name || r.os_user || 'unknown').trim() || 'unknown';
    const machine = String(r.machine_name || '').trim();

    if (!userMap.has(uname)) {
      userMap.set(uname, {
        user_name: uname,
        sld_generate: 0,
        pe_trace: 0,
        pe_build: 0,
        ai_parse: 0,
        sld_upload: 0,
        total_kwp: 0,
        total_tokens: 0,
        events: 0,
        last_seen: r.created_at || null,
        _machines: new Set(),
      });
    }
    const u = userMap.get(uname);
    u.events += 1;
    if (machine) u._machines.add(machine);
    if (r.created_at && (!u.last_seen || Date.parse(r.created_at) > Date.parse(u.last_seen))) {
      u.last_seen = r.created_at;
    }

    if (act === 'sld_generate') {
      totals.sld_generate += 1;
      u.sld_generate += 1;
      if (res === 'passed') totals.sld_passed += 1;
      if (Number.isFinite(kwp) && kwp > 0) {
        totals.total_kwp += kwp;
        u.total_kwp += kwp;
      }
    } else if (act === 'pe_trace') {
      totals.pe_trace += 1;
      u.pe_trace += 1;
    } else if (act === 'pe_build') {
      totals.pe_build += 1;
      u.pe_build += 1;
    } else if (act === 'ai_parse') {
      totals.ai_parse += 1;
      u.ai_parse += 1;
    } else if (act === 'sld_upload') {
      totals.sld_upload += 1;
      u.sld_upload += 1;
    } else if (act === 'app_open') {
      totals.app_open += 1;
    }

    if (Number.isFinite(tok) && tok > 0) {
      totals.total_tokens += tok;
      u.total_tokens += tok;
    }
  }

  totals.total_kwp = round2(totals.total_kwp);
  const byUser = [...userMap.values()]
    .map((u) => ({
      user_name: u.user_name,
      sld_generate: u.sld_generate,
      pe_trace: u.pe_trace,
      pe_build: u.pe_build,
      ai_parse: u.ai_parse,
      sld_upload: u.sld_upload,
      total_kwp: round2(u.total_kwp),
      total_tokens: u.total_tokens,
      events: u.events,
      last_seen: u.last_seen,
      machines: [...u._machines],
    }))
    .sort((a, b) => (b.sld_generate + b.pe_trace) - (a.sld_generate + a.pe_trace) || b.events - a.events);

  totals.active_users = byUser.length;

  const recent = [...filtered]
    .sort((a, b) => (Date.parse(b.created_at || 0) || 0) - (Date.parse(a.created_at || 0) || 0) || (Number(b.id) || 0) - (Number(a.id) || 0))
    .map((r) => ({
      id: r.id ?? null,
      created_at: r.created_at || null,
      user_name: r.user_name || r.os_user || 'unknown',
      machine_name: r.machine_name || '',
      app_version: r.app_version || '',
      revision: r.revision || '',
      action: r.action || '',
      invoice_number: r.invoice_number || null,
      drawing_no: r.drawing_no || null,
      result: r.result || null,
      kwp: r.kwp != null && Number.isFinite(Number(r.kwp)) ? Number(r.kwp) : null,
      module_count: r.module_count != null && Number.isFinite(Number(r.module_count)) ? Number(r.module_count) : null,
      model: r.model || null,
      tokens: r.tokens != null && Number.isFinite(Number(r.tokens)) ? Number(r.tokens) : null,
    }));

  return { totals, byUser, recent };
}

class UsageTracker {
  constructor({ getConfig, userDataDir, appVersion = '', fetchFn = null }) {
    this.getConfig = getConfig;
    this.userDataDir = userDataDir;
    this.queueFile = path.join(userDataDir, 'usage-queue.json');
    this.appVersion = appVersion;
    this.fetchFn = fetchFn || globalThis.fetch;
    this._flushPromise = null;
  }

  loadQueue() {
    try {
      if (!fs.existsSync(this.queueFile)) return [];
      const raw = fs.readFileSync(this.queueFile, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  saveQueue(items) {
    try {
      const list = Array.isArray(items) ? items.slice(-MAX_QUEUE) : [];
      if (list.length === 0) {
        if (fs.existsSync(this.queueFile)) fs.unlinkSync(this.queueFile);
        return;
      }
      fs.mkdirSync(this.userDataDir, { recursive: true });
      const tmp = `${this.queueFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(list), 'utf8');
      fs.renameSync(tmp, this.queueFile);
    } catch { /* best effort; never block app */ }
  }

  buildRow(ev = {}) {
    const cfg = (typeof this.getConfig === 'function' ? this.getConfig() : {}) || {};
    let osUser = '';
    try { osUser = os.userInfo().username || ''; } catch { /* ignore */ }
    let machineName = '';
    try { machineName = os.hostname() || ''; } catch { /* ignore */ }

    const row = {
      created_at: ev.created_at || new Date().toISOString(),
      action: String(ev.action || 'unknown'),
      user_name: String(ev.user_name || cfg.userName || osUser || 'unknown').trim() || 'unknown',
      os_user: osUser,
      machine_name: machineName,
      app_version: this.appVersion || '',
    };

    for (const k of ['invoice_number', 'drawing_no', 'revision', 'result', 'model']) {
      if (typeof ev[k] === 'string' && ev[k].trim()) row[k] = ev[k].trim();
    }
    for (const k of ['kwp', 'kwac']) {
      const n = Number(ev[k]);
      if (ev[k] !== null && ev[k] !== undefined && ev[k] !== '' && Number.isFinite(n)) row[k] = n;
    }
    for (const k of ['module_count', 'tokens']) {
      const n = Number(ev[k]);
      if (ev[k] !== null && ev[k] !== undefined && ev[k] !== '' && Number.isFinite(n)) row[k] = Math.round(n);
    }
    if (ev.meta && typeof ev.meta === 'object' && !Array.isArray(ev.meta)) {
      row.meta = ev.meta;
    } else {
      row.meta = {};
    }
    return row;
  }

  record(ev) {
    try {
      const q = this.loadQueue();
      q.push(this.buildRow(ev));
      this.saveQueue(q);
      this.flush().catch(() => {});
    } catch { /* never throw or block caller */ }
  }

  async flush() {
    if (this._flushPromise) return this._flushPromise;
    this._flushPromise = this._doFlush().finally(() => {
      this._flushPromise = null;
    });
    return this._flushPromise;
  }

  async _doFlush() {
    const initial = this.loadQueue();
    if (!initial.length) return { ok: true, sent: 0, remaining: 0 };

    const cfg = (typeof this.getConfig === 'function' ? this.getConfig() : {}) || {};
    const base = String(cfg.base || '').trim();
    const key = String(cfg.key || '').trim();
    if (!base || !key || typeof this.fetchFn !== 'function') {
      return { ok: false, sent: 0, remaining: initial.length };
    }

    let sent = 0;
    const url = `${base.replace(/\/+$/, '')}/api/data/${USAGE_TABLE}`;
    while (true) {
      const queue = this.loadQueue();
      if (!queue.length) return { ok: true, sent, remaining: 0 };

      const item = queue[0];
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10000);
      let r;
      try {
        r = await this.fetchFn(url, {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        });
      } catch (e) {
        return { ok: false, sent, remaining: this.loadQueue().length, error: e.message };
      } finally {
        clearTimeout(t);
      }

      if (r.ok) {
        const latest = this.loadQueue();
        latest.shift();
        this.saveQueue(latest);
        sent += 1;
      } else if (r.status === 400) {
        // Drop malformed row so it never deadlocks newer events.
        const latest = this.loadQueue();
        latest.shift();
        this.saveQueue(latest);
      } else {
        return { ok: false, sent, remaining: this.loadQueue().length, status: r.status };
      }
    }
  }

  async fetchSummary({ days = 30 } = {}) {
    const cfg = (typeof this.getConfig === 'function' ? this.getConfig() : {}) || {};
    const base = String(cfg.base || '').trim();
    const key = String(cfg.key || '').trim();
    if (!key) return { ok: false, error: 'No e-api key configured.' };
    if (!base) return { ok: false, error: 'No e-api base URL configured.' };

    const daysNum = Number(days) || 0;
    // Offline events can arrive late, so ID order is not timestamp order.
    const seen = new Set();
    const all = [];
    const limit = 100;

    for (let offset = 0; ; offset += limit) {
      const url = `${base.replace(/\/+$/, '')}/api/data/${USAGE_TABLE}?sort=id&order=desc&limit=${limit}&offset=${offset}`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      try {
        const r = await this.fetchFn(url, {
          signal: ctrl.signal,
          headers: { 'x-api-key': key },
        });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch { /* not json */ }
        if (!r.ok) {
          return { ok: false, status: r.status, error: `${r.status} ${body?.message || text.slice(0, 180)}` };
        }
        const rows = body?.data;
        if (!Array.isArray(rows)) return { ok: false, error: 'Unexpected usage response from e-api.' };
        const before = all.length;
        for (const row of rows) {
          if (row.id == null) return { ok: false, error: 'Usage event is missing its ID.' };
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          all.push(row);
        }
        if (rows.length < limit) break;
        if (all.length === before) return { ok: false, error: 'The API repeated a page. Refresh to retry.' };
      } catch (e) {
        return {
          ok: false,
          error: e.name === 'AbortError' ? 'e-api timed out loading usage.' : e.message,
        };
      } finally {
        clearTimeout(t);
      }
    }

    return {
      ok: true,
      days: daysNum,
      ...aggregateUsage(all, { days: daysNum }),
      pendingLocal: this.loadQueue().length,
    };
  }
}

module.exports = { UsageTracker, aggregateUsage, USAGE_TABLE };
