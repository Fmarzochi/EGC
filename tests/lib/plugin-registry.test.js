'use strict';

/**
 * Tests for scripts/lib/plugin-registry.js on a scratch home: the lock file
 * (absent, corrupt, written with its directory), a plugin installed from a
 * directory in every way it can be refused and the way it lands, the list,
 * the lookup, the removal, the update and the reinstall of what the lock
 * records, and the install from npm driven by a stand-in npm on the PATH
 * that hands over archives built here (a package that lands, npm that
 * fails or produces nothing, an archive that cannot be listed, one without
 * a package/ directory, one that carries a link).
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-plugin-registry-'));
const HOME = path.join(TMP, 'home');
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });

// The store lives under the home the environment names, read when the
// module loads: the scratch home is set before the module is required.
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete require.cache[require.resolve('../../scripts/lib/plugin-registry')];
const registry = require('../../scripts/lib/plugin-registry');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

const PLUGIN_JSON = { name: 'demo-plugin', version: '1.2.3', description: 'a demo', egcPeerVersion: '>=1.1.0' };
let counter = 0;

// A plugin source directory: plugin.json (an object, a string written as
// is, or null for none) and the content directories named, each with one
// file inside.
function makeSource({ json = PLUGIN_JSON, dirs = ['skills'], extra = () => {} } = {}) {
  const dir = path.join(TMP, `source-${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  if (json !== null) fs.writeFileSync(path.join(dir, 'plugin.json'), typeof json === 'string' ? json : JSON.stringify(json));
  for (const name of dirs) {
    fs.mkdirSync(path.join(dir, name, 'one'), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'one', 'README.md'), `# ${name}\n`);
  }
  extra(dir);
  return dir;
}

function canSymlink(dir) {
  try {
    fs.symlinkSync(path.join(dir, 'plugin.json'), path.join(dir, 'probe-link'));
    fs.unlinkSync(path.join(dir, 'probe-link'));
    return true;
  } catch (error) {
    // Only a platform without links for this user is a skip; anything else is a failure.
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) return false;
    throw error;
  }
}

function readLock() {
  return JSON.parse(fs.readFileSync(registry.PLUGINS_LOCK_PATH, 'utf8'));
}

function writeLock(lock) {
  fs.mkdirSync(path.dirname(registry.PLUGINS_LOCK_PATH), { recursive: true });
  fs.writeFileSync(registry.PLUGINS_LOCK_PATH, typeof lock === 'string' ? lock : JSON.stringify(lock));
}

// The tar of the system, at its fixed place, so no PATH entry decides which
// program builds the archives here.
const TAR = ['/usr/bin/tar', '/bin/tar'].find(candidate => fs.existsSync(candidate)) || null;

function tarAvailable() {
  return TAR !== null && spawnSync(TAR, ['--version'], { encoding: 'utf8', stdio: 'pipe' }).status === 0;
}

// An archive built from a stage directory whose root entry is `root`.
function buildArchive(name, root, fill) {
  const stage = path.join(TMP, `stage-${name}`);
  fs.mkdirSync(path.join(stage, root), { recursive: true });
  fill(path.join(stage, root));
  const archive = path.join(TMP, `${name}.tgz`);
  const packed = spawnSync(TAR, ['-czf', archive, '-C', stage, root], { encoding: 'utf8', stdio: 'pipe' });
  assert.strictEqual(packed.status, 0, packed.stderr);
  return archive;
}

console.log('\n=== Testing plugin-registry.js ===\n');

try {
  test('the store and its lock file live under the scratch home', () => {
    assert.ok(registry.getInstalledDir().startsWith(HOME));
    assert.ok(registry.PLUGINS_LOCK_PATH.startsWith(HOME));
    assert.deepStrictEqual(registry.listInstalledPlugins(), [], 'no lock file: nothing installed');
    assert.strictEqual(registry.getInstalledPlugin('demo'), null);
  });

  test('a corrupt lock file reads as empty, and an install writes it with its directory', () => {
    writeLock('{not json');
    assert.deepStrictEqual(registry.listInstalledPlugins(), []);
    fs.rmSync(path.dirname(registry.PLUGINS_LOCK_PATH), { recursive: true, force: true });
    const result = registry.installPluginFromDir(makeSource(), 'demo');
    assert.strictEqual(result.success, true, JSON.stringify(result));
    assert.ok(fs.existsSync(registry.PLUGINS_LOCK_PATH), 'the lock file was written with its directory');
    assert.strictEqual(readLock().schemaVersion, 'egc.plugins.v1');
  });

  test('an install from a directory is refused for a bad name, a missing or broken plugin.json, missing fields, a bad peer range or no content directory', () => {
    assert.deepStrictEqual(registry.installPluginFromDir(makeSource(), '../climb').errors, ["Invalid plugin name '../climb': use letters, digits, dots, dashes and underscores (optionally @scope/name)"]);
    assert.deepStrictEqual(registry.installPluginFromDir(makeSource({ json: null }), 'demo').errors, ['plugin.json not found']);
    const broken = registry.installPluginFromDir(makeSource({ json: '{broken' }), 'demo');
    assert.match(broken.errors[0], /^Invalid plugin\.json: /);
    const fields = registry.installPluginFromDir(makeSource({ json: { name: 'x', egcPeerVersion: '1.1.0' } }), 'demo');
    assert.deepStrictEqual(fields.errors, [
      'Missing required field: version',
      'Missing required field: description',
      'egcPeerVersion must be a semver range like ">=1.1.0"',
    ]);
    assert.deepStrictEqual(registry.installPluginFromDir(makeSource({ dirs: [] }), 'demo').errors, ['Plugin must contain at least one of: skills/, agents/, rules/ directory']);
  });

  test('a plugin.json that is a link, or a content directory that is a link, is refused', () => {
    const probe = makeSource();
    if (!canSymlink(probe)) { console.log('    (no symbolic links for this user here, skipped)'); return; }
    const linkedManifest = makeSource({ json: null, extra: dir => fs.symlinkSync(path.join(probe, 'plugin.json'), path.join(dir, 'plugin.json')) });
    assert.deepStrictEqual(registry.installPluginFromDir(linkedManifest, 'demo').errors, ['plugin.json must be a plain file, not a link']);
    const linkedDir = makeSource({ dirs: ['rules'], extra: dir => fs.symlinkSync(path.join(probe, 'skills'), path.join(dir, 'skills')) });
    assert.deepStrictEqual(registry.installPluginFromDir(linkedDir, 'demo').errors, ['skills/ must be a plain directory, not a link']);
  });

  test('a plugin that lands is copied without node_modules, recorded with its content, and replaced whole on the next install', () => {
    const source = makeSource({ dirs: ['skills', 'agents'], extra: dir => {
      fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), '');
    } });
    const result = registry.installPluginFromDir(source, '@scope/demo');
    assert.strictEqual(result.success, true, JSON.stringify(result));
    assert.deepStrictEqual(result.plugin.skills, ['one']);
    assert.deepStrictEqual(result.plugin.agents, ['one']);
    assert.deepStrictEqual(result.plugin.rules, []);
    assert.strictEqual(result.plugin.version, '1.2.3');
    const dir = registry.getPluginDir('@scope/demo');
    assert.ok(fs.existsSync(path.join(dir, 'skills', 'one', 'README.md')));
    assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'node_modules is never copied');
    fs.writeFileSync(path.join(dir, 'stale.txt'), 'from the previous install');
    assert.strictEqual(registry.installPluginFromDir(makeSource(), '@scope/demo').success, true);
    assert.ok(!fs.existsSync(path.join(dir, 'stale.txt')), 'the previous directory is wiped first');
    assert.deepStrictEqual(registry.getInstalledPlugin('@scope/demo').agents, [], 'the record follows the new content');
    assert.ok(registry.listInstalledPlugins().some(plugin => plugin.name === '@scope/demo'));
  });

  test('removal: a plugin not installed, one recorded under a name the store refuses, and one removed with its directory', () => {
    assert.deepStrictEqual(registry.removePlugin('ghost').errors, ['Plugin "ghost" is not installed']);
    const lock = readLock();
    lock.installed['../legacy'] = { name: '../legacy', version: '0.0.1' };
    writeLock(lock);
    assert.match(registry.removePlugin('../legacy').errors[0], /recorded under a name the store no longer accepts; remove its directory by hand/);
    assert.strictEqual(registry.installPluginFromDir(makeSource(), 'gone').success, true);
    const dir = registry.getPluginDir('gone');
    assert.ok(fs.existsSync(dir));
    assert.deepStrictEqual(registry.removePlugin('gone'), { success: true });
    assert.ok(!fs.existsSync(dir), 'the directory is gone');
    assert.strictEqual(registry.getInstalledPlugin('gone'), null);
    assert.deepStrictEqual(registry.removePlugin('gone').errors, ['Plugin "gone" is not installed']);
  });

  test('update: a plugin not installed, a refused name, no plugin.json, an unreadable one, and one without a name', () => {
    assert.deepStrictEqual(registry.updatePlugin('ghost').errors, ['Plugin "ghost" is not installed']);
    assert.match(registry.updatePlugin('../legacy').errors[0], /recorded under a name the store no longer accepts/);
    assert.strictEqual(registry.installPluginFromDir(makeSource(), 'upd').success, true);
    const manifest = path.join(registry.getPluginDir('upd'), 'plugin.json');
    fs.unlinkSync(manifest);
    assert.deepStrictEqual(registry.updatePlugin('upd').errors, ['Plugin "upd" has no plugin.json; cannot determine source']);
    fs.writeFileSync(manifest, '{broken');
    assert.deepStrictEqual(registry.updatePlugin('upd').errors, ['Cannot read plugin.json for "upd"']);
    fs.writeFileSync(manifest, JSON.stringify({ version: '1.0.0' }));
    assert.deepStrictEqual(registry.updatePlugin('upd').errors, ['plugin.json for "upd" is missing name field']);
  });

  test('reinstall: every recorded plugin is reinstalled from a staged copy, and a refused name or a missing plugin.json is reported in its place', () => {
    assert.strictEqual(registry.installPluginFromDir(makeSource({ dirs: ['rules'] }), 'again').success, true);
    fs.unlinkSync(path.join(registry.getPluginDir('upd'), 'plugin.json'));
    const results = registry.reinstallAllPlugins();
    const byName = Object.fromEntries(results.map(result => [result.name, result]));
    assert.deepStrictEqual(byName['../legacy'].errors, ['recorded under a name the store no longer accepts; cannot reinstall']);
    assert.deepStrictEqual(byName.upd.errors, ['plugin.json missing; cannot reinstall']);
    assert.strictEqual(byName.again.success, true, JSON.stringify(byName.again));
    assert.deepStrictEqual(byName.again.plugin.rules, ['one']);
    assert.ok(fs.existsSync(path.join(registry.getPluginDir('again'), 'rules', 'one', 'README.md')), 'the plugin is back in place');
  });

  if (process.platform !== 'win32' && tarAvailable()) {
    // A stand-in npm first on the PATH: `npm pack <package> --pack-destination <dir>`
    // copies the archive FAKE_NPM_TGZ names into <dir>, or fails, or does nothing.
    fs.writeFileSync(path.join(BIN, 'npm'), [
      '#!/bin/sh',
      'dest="$4"',
      'case "${FAKE_NPM_MODE:-ok}" in',
      '  fail) echo "boom: $2 is not in this registry" >&2; exit 1 ;;',
      '  empty) exit 0 ;;',
      '  *) cp "$FAKE_NPM_TGZ" "$dest/" ;;',
      'esac',
    ].join('\n') + '\n', { mode: 0o755 });
    process.env.PATH = `${BIN}${path.delimiter}${previous.PATH}`;
    const npm = (mode, tgz, fn) => {
      process.env.FAKE_NPM_MODE = mode;
      process.env.FAKE_NPM_TGZ = tgz || '';
      try { return fn(); } finally { delete process.env.FAKE_NPM_MODE; delete process.env.FAKE_NPM_TGZ; }
    };
    const fillPlugin = dir => {
      fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(PLUGIN_JSON));
      fs.mkdirSync(path.join(dir, 'skills', 'packed'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills', 'packed', 'SKILL.md'), '# packed\n');
    };

    test('an install from npm is refused for a bad name, when npm fails (with its words), and when it produces no archive', () => {
      assert.match(registry.installPluginFromNpm('demo-plugin', 'bad name').errors[0], /^Invalid plugin name/);
      assert.deepStrictEqual(npm('fail', '', () => registry.installPluginFromNpm('demo-plugin', 'fromnpm')).errors, ['Failed to download plugin from npm: boom: demo-plugin is not in this registry']);
      assert.deepStrictEqual(npm('empty', '', () => registry.installPluginFromNpm('demo-plugin', 'fromnpm')).errors, ['npm pack produced no .tgz file']);
    });

    test('an archive that cannot be listed, one without a package/ directory, and one that carries a link are refused before anything lands', () => {
      const notAnArchive = path.join(TMP, 'not-an-archive.tgz');
      fs.writeFileSync(notAnArchive, 'plain text, not gzip');
      assert.deepStrictEqual(npm('ok', notAnArchive, () => registry.installPluginFromNpm('demo-plugin', 'fromnpm')).errors, ['Plugin package refused', 'Failed to list the plugin package']);
      const noPackageDir = buildArchive('no-package-dir', 'pkg', fillPlugin);
      assert.deepStrictEqual(npm('ok', noPackageDir, () => registry.installPluginFromNpm('demo-plugin', 'fromnpm')).errors, ['Extracted package has no package/ directory']);
      if (canSymlink(TMP)) {
        const withLink = buildArchive('with-link', 'package', dir => { fillPlugin(dir); fs.symlinkSync('/etc/hostname', path.join(dir, 'evil')); });
        assert.deepStrictEqual(npm('ok', withLink, () => registry.installPluginFromNpm('demo-plugin', 'fromnpm')).errors, ['Plugin package refused', 'extracted entry is not a plain file or directory: package/evil']);
      }
      assert.strictEqual(registry.getInstalledPlugin('fromnpm'), null, 'nothing was recorded');
    });

    test('a package npm hands over lands from its package/ directory, and an update fetches the package plugin.json names', () => {
      const good = buildArchive('good', 'package', fillPlugin);
      const result = npm('ok', good, () => registry.installPluginFromNpm('demo-plugin', 'fromnpm'));
      assert.strictEqual(result.success, true, JSON.stringify(result));
      assert.deepStrictEqual(result.plugin.skills, ['packed']);
      assert.ok(fs.existsSync(path.join(registry.getPluginDir('fromnpm'), 'skills', 'packed', 'SKILL.md')));
      const updated = npm('ok', good, () => registry.updatePlugin('fromnpm'));
      assert.strictEqual(updated.success, true, JSON.stringify(updated));
      assert.deepStrictEqual(npm('fail', '', () => registry.updatePlugin('fromnpm')).errors, ['Failed to download plugin from npm: boom: demo-plugin is not in this registry']);
    });
  } else {
    console.log(`  (the install from npm cases were not exercised here: ${process.platform === 'win32' ? 'Windows spawns no npm by that name' : 'no tar at /usr/bin/tar or /bin/tar'})`);
  }
} finally {
  process.env.HOME = previous.HOME;
  process.env.USERPROFILE = previous.USERPROFILE;
  process.env.PATH = previous.PATH;
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
