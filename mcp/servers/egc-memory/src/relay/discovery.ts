import os from 'node:os';
import { Bonjour } from 'bonjour-service';
import type { Service } from 'bonjour-service';
import multicastDns from 'multicast-dns';
import type { DnsPacket, DnsRecord, RemoteInfo } from 'multicast-dns';

import { teamKeyMarker } from '../sync/envelope';

// The central announces itself on the home network by mDNS, as
// _egc-mesh._tcp, with a short tag of the team's marker in its TXT record:
// a machine of the team finds it without typing an address, and a central
// of another team on the same network is left alone. The tag is twelve
// characters of an HMAC under a key derived for the marker alone; nothing
// in it leads to the team key, and it opens nothing: the central still
// challenges every machine that connects.
export const MESH_SERVICE_TYPE = 'egc-mesh';
export const DISCOVERY_TIMEOUT_MS = 3000;
// A question is asked again this often while a search lasts: one question
// and its answer cross the network once each, and a frame of multicast is
// dropped on Wi-Fi often enough that a search of one question misses a
// central that is there (seen in the field between two machines on Wi-Fi,
// found by the second question every time). A search is a burst of a few
// questions over a few seconds, not a query kept open, so the interval
// stays the same.
export const ASK_AGAIN_MS = 1000;
// The interval a caller may ask for: anything below a tenth of a second,
// above what a timer of Node holds (2^31 - 1 ms, past which setInterval
// fires every millisecond), or no number at all, is the default, so a
// mistaken option never floods the network.
const ASK_AGAIN_FLOOR_MS = 100;
const ASK_AGAIN_CEILING_MS = 2_147_483_647;
// The port and the IPv4 group of multicast DNS (RFC 6762, section 3): a
// constant of the protocol, the same on every network, not an address of
// a machine or a setting.
export const MDNS_PORT = 5353;
const MDNS_GROUP_OCTETS = [224, 0, 0, 251];
export const MDNS_GROUP: RemoteInfo = { address: MDNS_GROUP_OCTETS.join('.'), port: MDNS_PORT };
// A one-shot answer lives this long at most (RFC 6762, section 6.7): the
// asker uses it at once, and no cache on the way keeps it.
export const ONE_SHOT_TTL_S = 10;
// The enumeration of service types, which an announcement carries and a
// one-shot answer about one service has no use for.
const SERVICE_TYPES_ENUMERATION = '_services._dns-sd._udp';

// The interval between the questions of a search, as a caller gave it or
// the default, never outside the floor and the ceiling.
export function askAgainInterval(requested: number | undefined): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return ASK_AGAIN_MS;
  return requested >= ASK_AGAIN_FLOOR_MS && requested <= ASK_AGAIN_CEILING_MS ? requested : ASK_AGAIN_MS;
}

// Asks the question of a browser again every interval until stopped; a
// question that fails to go out is reported to `onError` and the search
// goes on, since the next one may go.
export function askAgain(browser: { update(): void }, everyMs: number, onError: (error: Error) => void): () => void {
  const timer = setInterval(() => {
    try {
      browser.update();
    } catch (error) {
      onError(asError(error));
    }
  }, everyMs);
  return () => clearInterval(timer);
}
const TAG_LENGTH = 12;
const MAX_SERVICE_NAME = 63;

export function teamTag(teamKey: Buffer): string {
  return teamKeyMarker(teamKey).slice(0, TAG_LENGTH);
}

export interface Announcement {
  name: string;
  stop(): Promise<void>;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function sameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

// A one-shot question is a question sent from a port of the asker's own,
// not from the multicast port, and RFC 6762 (section 6.7) has a responder
// answer it to the asker alone, with the id of the question and a short
// life. On Wi-Fi a multicast frame to a machine is dropped more often than
// not (in the field, more than half of the answers of the central never
// reached the other machine while the central was up), and an answer sent
// to one machine crosses as one frame that the network delivers or repeats.
// The announcement of bonjour-service answers every question by multicast,
// so the central and the invitation answer the one-shot questions
// themselves, beside it, with the records of the announcement.
export function answerOneShotQuestions(service: Pick<Service, 'type' | 'records'>, onError: (error: Error) => void): { stop(): Promise<void> } {
  const typeName = `${service.type}.local`;
  const mdns = multicastDns({ reuseAddr: true, loopback: true });
  mdns.on('error', error => onError(asError(error)));
  mdns.on('query', (packet, rinfo) => {
    if (rinfo.port === MDNS_PORT) return;
    const asked = (packet.questions ?? []).some(question => (question.type === 'PTR' || question.type === 'ANY') && sameName(question.name, typeName));
    if (!asked) return;
    const records = service.records()
      .filter(record => !record.name.toLowerCase().startsWith(SERVICE_TYPES_ENUMERATION))
      .map(record => ({ ...record, ttl: Math.min(record.ttl, ONE_SHOT_TTL_S) }));
    const answers = records.filter(record => record.type === 'PTR');
    const additionals = records.filter(record => record.type !== 'PTR');
    // A conventional unicast answer, as the section asks: the id and the
    // question of the asker come back with the records.
    mdns.respond({ id: packet.id, questions: packet.questions, answers, additionals }, { address: rinfo.address, port: rinfo.port }, error => {
      if (error) onError(asError(error));
    });
  });
  return { stop: () => new Promise<void>(resolve => mdns.destroy(resolve)) };
}

// What a one-shot answer says about a service, in the fields the browser of
// bonjour-service fills from a multicast answer, so one handler reads both.
export interface AnsweredService {
  name: string;
  host: string;
  port: number;
  txt: Record<string, string>;
  addresses: string[];
  // Where the answer came from: the machine of the service.
  referer: { address: string };
}

// The key=value pairs of a TXT record, as bonjour-service reads them.
function textOf(record: DnsRecord | undefined): Record<string, string> {
  const txt: Record<string, string> = {};
  const data = record?.data;
  let parts: unknown[] = [];
  if (Array.isArray(data)) parts = data;
  else if (data !== undefined) parts = [data];
  for (const part of parts) {
    // A TXT record is a list of strings, as bytes or decoded; anything else
    // in its place is not a pair.
    const bytes = Buffer.isBuffer(part) ? part : null;
    let text: string | null = null;
    if (bytes) text = bytes.toString('utf8');
    else if (typeof part === 'string') text = part;
    if (text === null) continue;
    const equals = text.indexOf('=');
    if (equals <= 0) continue;
    txt[text.slice(0, equals).toLowerCase()] = text.slice(equals + 1);
  }
  return txt;
}

// The services of a type an answer names, each with its SRV, TXT and
// address records when the answer carries them; a pointer without an SRV
// record names nothing a machine can connect to.
export function servicesIn(packet: DnsPacket, typeName: string, rinfo: RemoteInfo): AnsweredService[] {
  const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
  const found: AnsweredService[] = [];
  for (const pointer of records) {
    if (pointer.type !== 'PTR' || !sameName(pointer.name, typeName) || typeof pointer.data !== 'string') continue;
    const fqdn = pointer.data;
    const srv = records.find(record => record.type === 'SRV' && sameName(record.name, fqdn))?.data as { port?: number; target?: string } | undefined;
    if (!srv || typeof srv.target !== 'string' || typeof srv.port !== 'number') continue;
    const target = srv.target;
    const addresses = records
      .filter(record => (record.type === 'A' || record.type === 'AAAA') && sameName(record.name, target))
      .map(record => record.data)
      .filter((data): data is string => typeof data === 'string');
    found.push({
      name: fqdn.slice(0, Math.max(0, fqdn.length - typeName.length - 1)),
      host: target,
      port: srv.port,
      txt: textOf(records.find(record => record.type === 'TXT' && sameName(record.name, fqdn))),
      addresses,
      referer: { address: rinfo.address },
    });
  }
  return found;
}

// A search from a port of its own, beside the browser on the multicast
// port: the question goes to the multicast group as any other, and the
// answer of a central or an invitation that follows the one-shot rule comes
// back to this socket alone. A responder of an older version answers the
// question of the browser by multicast, as before, so the two searches
// together hear every version.
export function oneShotSearch(serviceType: string, onService: (service: AnsweredService) => void, onError: (error: Error) => void): { ask(): void; stop(): Promise<void> } {
  const typeName = `_${serviceType}._tcp.local`;
  // Port 0: the socket takes a port of its own on the first question.
  const mdns = multicastDns({ port: 0, reuseAddr: false });
  mdns.on('error', error => onError(asError(error)));
  mdns.on('response', (packet, rinfo) => {
    for (const service of servicesIn(packet, typeName, rinfo)) onService(service);
  });
  return {
    ask: () => mdns.query({ questions: [{ name: typeName, type: 'PTR', class: 'IN' }] }, MDNS_GROUP, error => {
      if (error) onError(asError(error));
    }),
    stop: () => new Promise<void>(resolve => mdns.destroy(resolve)),
  };
}

// The announcement is optional for the central: an error of the mDNS
// socket or of the record, which arrives later, goes to `onError` and the
// central keeps serving.
export function announceCentral(options: { port: number; teamKey: Buffer; name?: string; onError?: (error: Error) => void }): Announcement {
  const onError = options.onError ?? ((): void => undefined);
  const bonjour = new Bonjour({}, (error: unknown) => onError(asError(error)));
  const name = (options.name ?? `EGC mesh on ${os.hostname().split('.')[0] || 'machine'}`).slice(0, MAX_SERVICE_NAME);
  const service = bonjour.publish({ name, type: MESH_SERVICE_TYPE, protocol: 'tcp', port: options.port, txt: { team: teamTag(options.teamKey), v: '1' } });
  service.on('error', (error: unknown) => onError(asError(error)));
  const oneShot = answerOneShotQuestions(service, onError);
  return {
    name,
    stop: () => new Promise<void>(resolve => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        bonjour.destroy();
        oneShot.stop().then(resolve, resolve);
      };
      // The goodbye packets go out first, so the other machines forget the
      // central at once instead of at the end of its record's life.
      bonjour.unpublishAll(finish);
      setTimeout(finish, 1000).unref();
    }),
  };
}

export interface FoundCentral {
  name: string;
  host: string;
  port: number;
  // What `egc mesh connect` takes: an IPv4 host:port, or an IPv6 one in brackets.
  address: string;
}

// The address the answer came from, when the record names it, since that
// one reached this machine (a machine with a container bridge announces
// that address too, and the first one named is not always the reachable
// one); an IPv4 address otherwise, since it is the plain host:port the
// configuration reads; an IPv6 one in brackets after that; nothing when
// the record came without an address.
export function pickAddress(service: { addresses?: string[]; referer?: { address: string } }): string | null {
  const addresses = service.addresses ?? [];
  const from = service.referer?.address;
  if (from && addresses.includes(from)) return from.includes(':') ? `[${from}]` : from;
  const v4 = addresses.find(address => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address));
  if (v4) return v4;
  const v6 = addresses.find(address => address.includes(':'));
  return v6 ? `[${v6}]` : null;
}

// A port a central can listen on: a TCP port, never 0.
function usablePort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

// What a search reads of a service, from either path.
type SeenService = { name: string; host: string; port: number; txt?: unknown; addresses?: string[]; referer?: { address: string } };

// The centrals of this team that answered on the local network within the
// timeout, by address; a central of another team, or one that gave no
// address or no usable port, is not listed. A failure of the search itself
// is thrown when nothing was found, so the person learns why.
export async function discoverCentrals(options: { teamKey: Buffer; timeoutMs?: number; askAgainMs?: number }): Promise<FoundCentral[]> {
  const tag = teamTag(options.teamKey);
  let failure: Error | null = null;
  const noteFailure = (error: Error): void => { failure ??= error; };
  const bonjour = new Bonjour({}, (error: unknown) => noteFailure(asError(error)));
  const found = new Map<string, FoundCentral>();
  const consider = (service: SeenService): void => {
    const txt = (service.txt ?? {}) as Record<string, unknown>;
    if (txt.team !== tag) return;
    const host = pickAddress(service);
    if (!host || !usablePort(service.port)) return;
    const address = `${host}:${service.port}`;
    found.set(address, { name: service.name, host: service.host, port: service.port, address });
  };
  const browser = bonjour.find({ type: MESH_SERVICE_TYPE, protocol: 'tcp' }, (service: Service) => consider(service));
  const oneShot = oneShotSearch(MESH_SERVICE_TYPE, consider, noteFailure);
  oneShot.ask();
  const stopAsking = askAgain({ update: () => { browser.update(); oneShot.ask(); } }, askAgainInterval(options.askAgainMs), noteFailure);
  await new Promise(resolve => setTimeout(resolve, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS));
  stopAsking();
  browser.stop();
  bonjour.destroy();
  await oneShot.stop();
  if (found.size === 0 && failure) throw failure;
  return [...found.values()].sort((left, right) => left.address.localeCompare(right.address));
}
