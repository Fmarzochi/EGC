#!/usr/bin/env node
'use strict';

/**
 * Installs the dependencies of an MCP server for the CI and makes sure the
 * native sqlite3 came with them.
 *
 * sqlite3 is an optional dependency of the servers: when its prebuilt binary
 * does not download and the build from source fails, `npm ci` drops it in
 * silence and still exits 0, the servers fall back to the portable engine,
 * and the suites that read the store through the native module crash with
 * "Cannot find module". The lanes exist to test the native engine, so the
 * install is repeated until the module loads, with the install scripts in
 * the foreground so the reason shows, and fails aloud when it never does.
 *
 * Usage: node scripts/ci/install-server.js <server-dir> [--attempts N]
 *
 * EGC_NPM names the npm to run in place of the one on PATH (the suite gives
 * a stand-in).
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_ATTEMPTS = 3;

function usage(message) {
  console.error(`ERROR: ${message}`);
  console.error('Usage: node scripts/ci/install-server.js <server-dir> [--attempts N]');
  process.exit(1);
}

function parseArgs(argv) {
  let dir = null;
  let attempts = DEFAULT_ATTEMPTS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--attempts') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) usage('--attempts takes a whole number of at least 1');
      attempts = value;
    } else if (arg.startsWith('--') || dir !== null) {
      usage(`Unknown argument: ${arg}`);
    } else {
      dir = arg;
    }
  }
  if (dir === null) usage('the directory of the server is required');
  return { dir: path.resolve(dir), attempts };
}

function exitOf(result) {
  return result.status === null ? `signal ${result.signal}` : `status ${result.status}`;
}

// The install itself: npm ci in the directory of the server, its scripts in
// the foreground so a prebuilt binary that does not download says so. Null
// when npm ended well, the reason otherwise.
function installFailure(dir) {
  const npm = process.env.EGC_NPM || (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const result = spawnSync(npm, ['ci', '--foreground-scripts'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error) return `npm could not be run: ${result.error.message}`;
  if (result.status !== 0) return `npm ci exited with ${exitOf(result)}`;
  return null;
}

// Whether the native sqlite3 of the server loads, in a process of its own so
// a binary that aborts cannot take this one down. Null when it loads, the
// first line of the reason when it does not.
function sqliteFailure(dir) {
  const module = path.join(dir, 'node_modules', 'sqlite3');
  const probe = 'try { require(process.argv[1]); } catch (error) { console.error(String(error.message).split("\\n")[0]); process.exit(1); }';
  const result = spawnSync(process.execPath, ['-e', probe, module], { encoding: 'utf8' });
  if (result.error) return `the probe could not be run: ${result.error.message}`;
  if (result.status === 0) return null;
  const reason = (result.stderr || '').trim().split('\n')[0];
  return reason || `the probe exited with ${exitOf(result)}`;
}

function main() {
  const { dir, attempts } = parseArgs(process.argv.slice(2));
  const shown = path.relative(process.cwd(), dir) || '.';
  if (!fs.existsSync(path.join(dir, 'package.json'))) usage(`${shown} has no package.json`);
  let failure = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    failure = installFailure(dir) ?? sqliteFailure(dir);
    if (failure === null) {
      console.log(`${shown}: dependencies installed, the native sqlite3 loads`);
      return;
    }
    if (attempt < attempts) {
      console.log(`${shown}: the native sqlite3 did not come with the install (attempt ${attempt} of ${attempts}): ${failure}. Installing again.`);
    }
  }
  const times = attempts === 1 ? '1 attempt' : `${attempts} attempts`;
  console.error(`ERROR: ${shown}: the native sqlite3 did not come with the install after ${times}: ${failure}`);
  process.exit(1);
}

main();
