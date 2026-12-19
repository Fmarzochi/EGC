'use strict';

// The addresses of a vault on one machine as the others reach it: the SSH
// URL with its host, port and path, what counts as a network share, what
// counts as a vault on this machine, and what --vault-address accepts.

const assert = require('node:assert');
const os = require('node:os');
const { remoteForOthers, isNetworkShare, sshHostPart, isVaultOnThisMachine, isVaultAddress } = require('../../scripts/lib/team-remote-address');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}\n    ${error.message}`);
    failed++;
  }
}

const win = process.platform === 'win32';
const account = encodeURIComponent((() => { try { return os.userInfo().username; } catch { return 'you'; } })());
const vault = win ? 'C:\\vault.git' : '/vault.git';
const vaultPath = win ? '/C:/vault.git' : '/vault.git';

console.log('\n=== team-remote-address ===\n');

test('the SSH URL names the account, the host and the path of the vault, each part encoded', () => {
  const dir = win ? 'C:\\Users\\me\\.egc\\team vault.git' : '/home/me/.egc/team vault.git';
  const expected = win ? `ssh://${account}@desk.local/C:/Users/me/.egc/team%20vault.git` : `ssh://${account}@desk.local/home/me/.egc/team%20vault.git`;
  assert.strictEqual(remoteForOthers(dir, 'desk.local').remote, expected);
});

test('the host defaults to the name of this machine, and an empty address is the name of this machine too', () => {
  assert.ok(remoteForOthers(vault).remote.startsWith(`ssh://${account}@${os.hostname()}/`), remoteForOthers(vault).remote);
  assert.ok(remoteForOthers(vault, '').remote.startsWith(`ssh://${account}@${os.hostname()}/`), 'never an empty host');
  if (win) {
    assert.strictEqual(remoteForOthers('\\vault.git', 'desk').remote, `ssh://${account}@desk/vault.git`, 'a path rooted without a drive keeps one slash');
    assert.strictEqual(remoteForOthers('\\\\?\\C:\\vault.git', 'desk').remote, `ssh://${account}@desk/C:/vault.git`, 'the device prefix of a drive is dropped');
    assert.strictEqual(remoteForOthers('//./C:/vault.git', 'desk').remote, `ssh://${account}@desk/C:/vault.git`);
  }
});

test('the host keeps a port after a colon, and an IPv6 address goes in brackets unless it came in them', () => {
  assert.strictEqual(remoteForOthers(vault, 'home.example.net:2222').remote, `ssh://${account}@home.example.net:2222${vaultPath}`);
  assert.strictEqual(remoteForOthers(vault, '192.0.2.10').remote, `ssh://${account}@192.0.2.10${vaultPath}`);
  assert.strictEqual(remoteForOthers(vault, '2001:db8::7').remote, `ssh://${account}@[2001:db8::7]${vaultPath}`);
  assert.strictEqual(remoteForOthers(vault, '[2001:db8::7]:2222').remote, `ssh://${account}@[2001:db8::7]:2222${vaultPath}`);
});

test('sshHostPart leaves a name, a name with a port and a bracketed address as they are, and brackets a bare IPv6 one', () => {
  assert.strictEqual(sshHostPart('desk'), 'desk');
  assert.strictEqual(sshHostPart('desk:22'), 'desk:22');
  assert.strictEqual(sshHostPart('[::1]'), '[::1]');
  assert.strictEqual(sshHostPart('[::1]:2222'), '[::1]:2222');
  assert.strictEqual(sshHostPart('2001:db8::1'), '[2001:db8::1]');
});

test('a network share, in either form of its slashes, is a share on Windows only, and crosses as it is there', () => {
  assert.strictEqual(isNetworkShare('\\\\server\\share\\vault.git'), win);
  assert.strictEqual(isNetworkShare('//server/share/vault.git'), win);
  assert.strictEqual(isNetworkShare('/home/me/vault.git'), false);
  if (win) {
    assert.strictEqual(remoteForOthers('\\\\server\\share\\vault.git').remote, '\\\\server\\share\\vault.git');
    assert.strictEqual(remoteForOthers('//server/share/vault.git').remote, '//server/share/vault.git');
    assert.strictEqual(isNetworkShare('\\\\?\\C:\\vault.git'), false, 'a device path names this machine alone');
    assert.strictEqual(isNetworkShare('\\\\.\\C:\\vault.git'), false);
    assert.strictEqual(isNetworkShare('///vault.git'), false);
  }
});

test('a vault on this machine is an absolute path of this platform; a URL, a share and a path of another platform are not', () => {
  assert.strictEqual(isVaultOnThisMachine(win ? 'C:\\Users\\me\\.egc\\team-vault.git' : '/home/me/.egc/team-vault.git'), true);
  assert.strictEqual(isVaultOnThisMachine('https://example.com/team/brain.git'), false);
  assert.strictEqual(isVaultOnThisMachine('ssh://me@desk/home/me/vault.git'), false);
  assert.strictEqual(isVaultOnThisMachine('git@github.com:me/brain.git'), false);
  assert.strictEqual(isVaultOnThisMachine('relative/vault.git'), false);
  if (win) {
    assert.strictEqual(isVaultOnThisMachine('\\\\server\\share\\vault.git'), false);
    assert.strictEqual(isVaultOnThisMachine('//server/share/vault.git'), false);
  } else {
    assert.strictEqual(isVaultOnThisMachine('C:\\Users\\me\\vault.git'), false);
  }
});

test('a vault address is a host name, an IPv4 address or an IPv6 one, with a port from 1 to 65535 when given, and nothing else', () => {
  for (const good of ['desk', 'home.example.net', 'home.example.net:2222', '192.0.2.10', '192.0.2.10:22', '2001:db8::7', '[2001:db8::7]', '[2001:db8::7]:2222', 'a1.example.net']) {
    assert.strictEqual(isVaultAddress(good), true, good);
  }
  for (const bad of ['', 'home.example.net/vault', 'me@home.example.net', '-host', 'home-', 'home..net', 'home example', 'home:', 'home:abc', 'host:0', 'host:022', 'host:65536', 'host:99999', '[2001:db8::7]:', '[2001:db8::7]:0', '[2001:db8::7]:00022', '[not-an-address]', ':::', '::', '[::]', '[::]:22', '2001:db8::zz', 'host:1:2', '0.0.0.0', '0.0.0.0:22', '127.0.0.1', '127.1.2.3:22', '::1', '[::1]', '[::1]:2222', '0:0:0:0:0:0:0:1', '999.999.999.999', '1.2.3', '12345', '2001:db8::1%eth0', '[2001:db8::1%eth0]:22', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.net`]) {
    assert.strictEqual(isVaultAddress(bad), false, bad);
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
