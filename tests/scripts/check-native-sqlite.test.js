'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'check-native-sqlite.js');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing check-native-sqlite.js ===\n');
  let passed = 0;
  let failed = 0;

  if (test('exits 0 quietly when the native sqlite3 binary loads', () => {
    let native = true;
    try { require('sqlite3'); } catch { native = false; }
    const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
    if (native) {
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
    } else {
      assert.strictEqual(result.status, 1);
      assert.ok(result.stderr.trim().length > 0, 'the reason must be printed');
    }
  })) passed++; else failed++;

  if (test('reports the load failure on stderr with exit 1 when the binary is unusable', () => {
    // A copy of the probe next to a sqlite3 that throws on load, the shape of
    // a module whose native binding does not load: the resolution finds this
    // one first, wherever the checkout or the home keeps a sqlite3 that works
    // (a Windows profile often has a node_modules above the temp directory).
    const os = require('os');
    const fs = require('fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-native-sqlite-'));
    try {
      const copy = path.join(dir, 'check-native-sqlite.js');
      fs.copyFileSync(SCRIPT, copy);
      const stub = path.join(dir, 'node_modules', 'sqlite3');
      fs.mkdirSync(stub, { recursive: true });
      fs.writeFileSync(path.join(stub, 'package.json'), JSON.stringify({ name: 'sqlite3', version: '0.0.0-stub', main: 'index.js' }));
      fs.writeFileSync(path.join(stub, 'index.js'), "throw new Error('node_sqlite3.node: the native binding does not load (test stub)\\nsecond line of the error');\n");
      const result = spawnSync(process.execPath, [copy], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      assert.strictEqual(result.status, 1, result.stderr);
      assert.strictEqual(result.stderr.trim(), 'node_sqlite3.node: the native binding does not load (test stub)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
