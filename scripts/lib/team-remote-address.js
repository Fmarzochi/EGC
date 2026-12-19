'use strict';

// The addresses of a vault that lives on one machine, as the other machines
// of the team reach it: the SSH URL `egc team host` prints and `egc team
// invite` hands to a new machine, and the checks on what an address is.

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// The remote the other machines use for a vault on this one. A network share
// on Windows (\\server\share\...) is opened by the machines as a path;
// anything else is reached over SSH, with the account, the host (the name of
// this machine, or an address another machine reaches it by, with a port
// after a colon when SSH is not on 22) and the absolute path (a Windows path
// keeps its drive after the slash, the way git reads it), each part encoded
// for a URL.
function remoteForOthers(dir, host = os.hostname()) {
  if (isNetworkShare(dir)) {
    return { remote: dir, note: 'The other machines open the share by that path, so it has to be reachable from each of them under the same name.' };
  }
  const account = accountName();
  // An empty address (a connection gone before it was read) is the name of
  // this machine, never an empty host.
  const shownHost = sshHostPart(host || os.hostname());
  // A Windows path after one slash, its separators forward, without the
  // device prefix of a drive (\\\\?\\C:\\... is C:\\... to git on the other side);
  // a path rooted without a drive keeps one slash, not two.
  const plainDir = process.platform === 'win32' ? dir.replace(/^[\\/]{2}[.?][\\/](?=[a-zA-Z]:)/, '') : dir;
  const posixPath = process.platform === 'win32' ? `/${plainDir.replaceAll('\\', '/').replace(/^\/+/, '')}` : dir;
  const encodedPath = posixPath.split('/').map(part => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/');
  return {
    remote: `ssh://${encodeURIComponent(account)}@${shownHost}${encodedPath}`,
    note: `The other machines reach this one over SSH: an SSH server running here, a key of theirs authorized for ${account}, and git installed here. Away from home, this machine has to be reachable: the SSH port forwarded on your router, with the address of your home in place of ${host} (an IPv6 address in brackets) and the forwarded port after it (:<port>) when it is not 22, or the address of a VPN you already have; a vault on a git host is reachable from anywhere with nothing to open.`,
  };
}

// A Windows network share, in either form of its slashes (\\\\server\\share or
// //server/share): a path the other machines open under the same name. A
// device path (\\\\?\\ or \\\\.\\) names this machine alone and is no share.
function isNetworkShare(dir) {
  return process.platform === 'win32' && /^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]/.test(dir);
}

// The host part of an SSH URL from an address as the person gives it: a name
// or an IPv4 address, with its port after a colon when there is one, as it
// is; an IPv6 address in brackets, unless it already came in brackets (with
// or without a port after them).
function sshHostPart(address) {
  if (address.startsWith('[')) return address;
  return address.split(':').length > 2 ? `[${address}]` : address;
}

// Whether the remote of the team is a vault on this machine: an absolute path
// here, which another machine cannot open as it is; a URL or a Windows
// network share is reachable from the others.
function isVaultOnThisMachine(remote) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return false;
  return !isNetworkShare(remote) && path.isAbsolute(remote);
}

// The host and the port of an address as --vault-address takes it: an IPv6
// address in brackets with a port after them or alone, a bare IPv6 address
// (which carries no port), or a name or IPv4 address with a port after a
// colon; nothing else (no path, no account, no spaces). A port is a number
// from 1 to 65535; a host that is none of those forms is null.
function splitVaultAddress(value) {
  const bracketed = /^(\[[^\]\s]+\])(?::(\d{1,5}))?$/.exec(value);
  if (bracketed) return { host: bracketed[1], port: portNumber(bracketed[2]) };
  if (value.split(':').length > 2) return { host: value, port: null };
  const plain = /^([^\s/@[\]:]+)(?::(\d{1,5}))?$/.exec(value);
  return plain ? { host: plain[1], port: portNumber(plain[2]) } : { host: null, port: null };
}

// The port after the colon as a number: none when there was none, and NaN
// for digits a URL would not carry as they are (a leading zero).
function portNumber(digits) {
  if (digits === undefined) return null;
  return digits.length > 1 && digits.startsWith('0') ? Number.NaN : Number(digits);
}

// A label of a host name: letters, digits and hyphens, neither first nor
// last a hyphen, at most 63 characters.
function isHostLabel(label) {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label);
}

// An IPv6 address another machine can reach: neither the unspecified one
// nor the loopback, and without a zone, which names an interface of this
// machine alone.
function isReachableIpv6(address) {
  return net.isIPv6(address) && !address.includes('%') && !/^(0*:)+0*1?$/.test(address);
}

// An IPv4 address another machine can reach: neither the unspecified one
// nor a loopback one.
function isReachableIpv4(address) {
  return net.isIPv4(address) && address !== '0.0.0.0' && !address.startsWith('127.');
}

// A host name another machine can reach: labels joined by dots, at most 253
// characters in all, and the last label not made of digits alone (that is
// a number, not a name).
function isHostName(host) {
  const labels = host.split('.');
  return host.length <= 253 && labels.every(isHostLabel) && !/^\d+$/.test(labels[labels.length - 1]);
}

// Whether a value is an address the other machines reach this one by: a host
// name or an IPv4 address (not the unspecified one), with a port from 1 to
// 65535 when given; an IPv6 address in brackets, with or without a port; or
// a bare IPv6 address.
function isVaultAddress(value) {
  const { host, port } = splitVaultAddress(value);
  if (host === null) return false;
  if (port !== null && !(port >= 1 && port <= 65535)) return false;
  if (host.startsWith('[')) return isReachableIpv6(host.slice(1, -1));
  if (host.includes(':')) return isReachableIpv6(host);
  if (net.isIPv4(host)) return isReachableIpv4(host);
  return isHostName(host);
}

// The account of this session, or a placeholder when the system cannot tell
// (a container with an account number and no name).
function accountName() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return 'you';
  }
}

module.exports = { remoteForOthers, isNetworkShare, sshHostPart, isVaultOnThisMachine, isVaultAddress, accountName };
