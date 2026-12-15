// Unit tests for app/updater.js (rate-limit resilience + library merge).
// Run with: node app/test-updater.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Updater } = require('./updater');

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sld-updater-test-'));
  try {
    const oldSha = '1111111111111111111111111111111111111111';
    const newSha = '2222222222222222222222222222222222222222';
    let apiCalls = 0;

    const mockFetch = async (url) => {
      if (url.includes('/info/refs?service=git-upload-pack')) {
        return {
          ok: true,
          status: 200,
          text: async () => `001e# service=git-upload-pack\n00000088${newSha} refs/heads/main\n`,
        };
      }
      if (url.includes('raw.githubusercontent.com') && url.endsWith('/app/package.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ version: '0.2.1' }),
        };
      }
      if (url.includes('api.github.com')) {
        apiCalls += 1;
        return {
          ok: false,
          status: 403,
          text: async () => '{"message":"API rate limit exceeded"}',
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // 1. Zip mode detects update even when api.github.com returns 403 rate limit
    const root1 = path.join(tmpDir, 'zip1');
    fs.mkdirSync(root1, { recursive: true });
    fs.writeFileSync(path.join(root1, '.sld-version'), oldSha + '\n', 'utf8');

    const up1 = new Updater(root1, { fetchFn: mockFetch });
    const chk1 = await up1.check();
    assert.strictEqual(chk1.ok, true);
    assert.strictEqual(chk1.mode, 'zip');
    assert.strictEqual(chk1.available, true);
    assert.strictEqual(chk1.remote, newSha);
    assert.strictEqual(chk1.remoteVersion, '0.2.1');
    assert.strictEqual(chk1.changes[0].msg, 'SLD Studio v0.2.1');

    // 2. Zip mode up-to-date never calls api.github.com at all
    apiCalls = 0;
    fs.writeFileSync(path.join(root1, '.sld-version'), newSha + '\n', 'utf8');
    const chk2 = await up1.check();
    assert.strictEqual(chk2.ok, true);
    assert.strictEqual(chk2.available, false);
    assert.strictEqual(chk2.remote, newSha);
    assert.strictEqual(apiCalls, 0, 'Up-to-date check should never call rate-limited api.github.com');

    // 3. mergeLibrary adds new entries while preserving local edits
    const srcLib = path.join(tmpDir, 'upstream-modules.json');
    const dstLib = path.join(tmpDir, 'local-modules.json');
    fs.writeFileSync(dstLib, JSON.stringify({ existing_mod: { brand: 'Custom', wattage_wp: 600 } }), 'utf8');
    fs.writeFileSync(srcLib, JSON.stringify({
      existing_mod: { brand: 'Upstream', wattage_wp: 550 },
      new_mod: { brand: 'NewBrand', wattage_wp: 650 },
    }), 'utf8');
    up1.mergeLibrary(srcLib, dstLib);
    const merged = JSON.parse(fs.readFileSync(dstLib, 'utf8'));
    assert.strictEqual(merged.existing_mod.brand, 'Custom', 'Existing local entry must be kept');
    assert.strictEqual(merged.new_mod.wattage_wp, 650, 'New upstream entry must be added');

    console.log('All 3 updater tests passed OK.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
