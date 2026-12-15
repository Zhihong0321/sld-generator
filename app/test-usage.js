// Unit & integration tests for app/usage.js.
// Run with: node app/test-usage.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UsageTracker, aggregateUsage, USAGE_TABLE } = require('./usage');

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sld-usage-test-'));
  try {
    // 1. record() + flush() posts normalized row and clears usage-queue.json
    const posted = [];
    let cfg = { base: 'https://eapi.test', key: 'test-key-123', userName: 'Aiman' };
    let mode = 'ok';
    const mockFetch = async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'POST') {
        if (mode === 'network_err') throw new Error('network down');
        if (mode === 'bad_400') {
          mode = 'ok';
          return { ok: false, status: 400, text: async () => 'bad payload' };
        }
        posted.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
        return { ok: true, status: 201, text: async () => '{"ok":true}' };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    };

    const u = new UsageTracker({ getConfig: () => cfg, userDataDir: tmpDir, appVersion: '0.1.0', fetchFn: mockFetch });
    u.record({ action: 'sld_generate', invoice_number: 'INV-1001', drawing_no: 'SLD-INV-1001', revision: '01', result: 'passed', kwp: 8.8, kwac: 8.0, module_count: 16 });
    const f1 = await u.flush();
    assert.strictEqual(f1.ok, true);
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].url, `https://eapi.test/api/data/${USAGE_TABLE}`);
    assert.strictEqual(posted[0].headers['x-api-key'], 'test-key-123');
    assert.strictEqual(posted[0].body.user_name, 'Aiman');
    assert.strictEqual(posted[0].body.kwp, 8.8);
    assert.strictEqual(posted[0].body.module_count, 16);
    assert.strictEqual(fs.existsSync(u.queueFile), false, 'Queue file should be removed when empty');

    // 2. Offline / locked resilience: missing key or network error preserves queue and flushes in order
    cfg = { base: 'https://eapi.test', key: '', userName: 'Aiman' };
    u.saveQueue([
      u.buildRow({ action: 'pe_trace', invoice_number: 'INV-1', result: 'ok', module_count: 10 }),
    ]);
    const fLocked = await u.flush();
    assert.strictEqual(fLocked.ok, false);
    assert.strictEqual(fLocked.remaining, 1);
    assert(fs.existsSync(u.queueFile));

    cfg = { base: 'https://eapi.test', key: 'test-key-123', userName: 'Aiman' };
    mode = 'network_err';
    u.saveQueue([
      u.buildRow({ action: 'pe_trace', invoice_number: 'INV-1', result: 'ok', module_count: 10 }),
      u.buildRow({ action: 'sld_generate', invoice_number: 'INV-2', result: 'passed', kwp: 6.5 }),
    ]);
    const fOffline = await u.flush();
    assert.strictEqual(fOffline.ok, false);
    assert.strictEqual(fOffline.remaining, 2);

    mode = 'ok';
    const fOnline = await u.flush();
    assert.strictEqual(fOnline.ok, true);
    assert.strictEqual(fOnline.sent, 2);
    assert.strictEqual(posted.length, 3);
    assert.strictEqual(posted[1].body.invoice_number, 'INV-1');
    assert.strictEqual(posted[2].body.invoice_number, 'INV-2');

    // 3. HTTP 400 drops only the bad row without stalling subsequent rows
    u.saveQueue([
      u.buildRow({ action: 'bad_event' }),
      u.buildRow({ action: 'ai_parse', result: 'ok', model: 'gpt-6.1-terra', tokens: 500 }),
    ]);
    mode = 'bad_400';
    const fDrop = await u.flush();
    assert.strictEqual(fDrop.ok, true);
    assert.strictEqual(fDrop.sent, 1);
    assert.strictEqual(fDrop.remaining, 0);
    assert.strictEqual(posted[3].body.action, 'ai_parse');

    // 4. aggregateUsage totals, byUser sorting, recent, and days cutoff
    const now = Date.parse('2026-12-15T12:00:00Z');
    const rows = [
      { id: 1, created_at: '2026-10-01T00:00:00Z', action: 'sld_generate', user_name: 'OldUser', result: 'passed', kwp: 10 },
      { id: 2, created_at: '2026-12-14T10:00:00Z', action: 'sld_generate', user_name: 'Bella', machine_name: 'PC-2', result: 'passed', kwp: 8.5 },
      { id: 3, created_at: '2026-12-15T08:00:00Z', action: 'sld_generate', user_name: 'Aiman', machine_name: 'PC-1', result: 'passed', kwp: 12.0 },
      { id: 4, created_at: '2026-12-15T09:00:00Z', action: 'pe_trace', user_name: 'Aiman', machine_name: 'PC-1', result: 'ok', module_count: 20, tokens: 1200 },
      { id: 5, created_at: '2026-12-15T09:05:00Z', action: 'sld_upload', user_name: 'Aiman', machine_name: 'PC-1', result: 'ok' },
      { id: 6, created_at: '2026-12-15T09:10:00Z', action: 'ai_parse', user_name: 'Bella', machine_name: 'PC-2', result: 'ok', tokens: 300 },
    ];

    const agg30 = aggregateUsage(rows, { days: 30, now });
    assert.strictEqual(agg30.totals.events, 5);
    assert.strictEqual(agg30.totals.sld_generate, 2);
    assert.strictEqual(agg30.totals.sld_passed, 2);
    assert.strictEqual(agg30.totals.pe_trace, 1);
    assert.strictEqual(agg30.totals.ai_parse, 1);
    assert.strictEqual(agg30.totals.sld_upload, 1);
    assert.strictEqual(agg30.totals.active_users, 2);
    assert.strictEqual(agg30.totals.total_kwp, 20.5);
    assert.strictEqual(agg30.totals.total_tokens, 1500);

    assert.strictEqual(agg30.byUser[0].user_name, 'Aiman'); // 1 SLD + 1 PE = 2 > Bella's 1
    assert.strictEqual(agg30.byUser[0].sld_generate, 1);
    assert.strictEqual(agg30.byUser[0].pe_trace, 1);
    assert.strictEqual(agg30.byUser[0].sld_upload, 1);
    assert.strictEqual(agg30.byUser[1].user_name, 'Bella');
    assert.strictEqual(agg30.recent[0].id, 6);

    const aggAll = aggregateUsage(rows, { days: 0, now });
    assert.strictEqual(aggAll.totals.events, 6);
    assert.strictEqual(aggAll.totals.active_users, 3);

    // History must not stop at 50 displayed events or 1,000 fetched events.
    const history = Array.from({ length: 1027 }, (_, id) => ({
      id, app_version: '0.2.3', action: 'app_open', created_at: new Date().toISOString(),
    }));
    history[99].created_at = '2001-01-01T00:00:00Z'; // late offline submission
    u.fetchFn = async url => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return { ok: true, text: async () => JSON.stringify({ data: history.slice(offset, offset + 100) }) };
    };
    const complete = await u.fetchSummary({ days: 0 });
    assert.strictEqual(complete.recent.length, 1027);
    assert.strictEqual(complete.recent[0].app_version, '0.2.3');
    assert.strictEqual((await u.fetchSummary({ days: 7 })).totals.events, 1026);
    u.fetchFn = async () => ({ ok: true, text: async () => JSON.stringify({ data: history.slice(0, 100) }) });
    assert.strictEqual((await u.fetchSummary()).ok, false);

    console.log('All usage tracker tests passed OK.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
