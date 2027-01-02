import WebSocket from 'ws';
import type { RawData } from 'ws';

import { CLOSE_REPLACED, HEARTBEAT_MS } from './hub';
import { openNatsLink } from './link-nats';
import { centralKind } from './mesh-config';
import { MESH_PROTOCOL_VERSION, helloProof, parseHubFrame } from './protocol';
import type { HubFrame } from './protocol';

// The link between the bridge of a machine and what relays for its team: the
// central of `egc mesh serve`, over a WebSocket, or a NATS server the person
// runs. The bridge speaks the frames of the central over either; a link turns
// what its transport carries into those frames, in the order they came, and
// says once when it is gone and why.
export type LinkClose =
  | { kind: 'replaced' }
  | { kind: 'lost'; reason: string };

export interface LinkEvents {
  frame(frame: HubFrame): void;
  closed(cause: LinkClose): void;
}

export interface LinkOptions {
  central: string;
  machineId: string;
  authKey: Buffer;
  teamKey: Buffer;
  // The credentials file of this machine on a NATS server; the central of
  // egc mesh serve takes none, the team key answers its challenge.
  authFile: string | null;
  log: (line: string) => void;
  // How long the link to the central may stay silent before it is taken as
  // lost; a test shortens it.
  livenessMs?: number;
}

export interface CentralLink {
  // Whether what relays tells who comes and goes: the central does; a NATS
  // server does not, so over it the bridges tell each other.
  readonly tellsPresence: boolean;
  // Hands a sealed box to the relay; false when there is no connection to
  // hand it to.
  send(to: string, id: string, box: string): boolean;
  // Closes the link and waits, briefly, for the close to go through.
  close(): Promise<void>;
}

export type LinkOpener = (options: LinkOptions, events: LinkEvents) => CentralLink;

const CLOSE_WAIT_MS = 1000;
// The central pings every machine once per HEARTBEAT_MS; a link that hears
// nothing at all (no ping, no frame) for two of those periods and a margin is
// gone, whatever the socket believes. A network that went away under the
// machine (a hotspot, a cable, a sleep) never closes the socket: the kernel
// keeps retransmitting for many minutes before it gives up, and until then the
// bridge would report itself connected and the status would say so.
export const LIVENESS_MS = 2 * HEARTBEAT_MS + 15_000;

// The link to the central of egc mesh serve: it answers the challenge with
// the key derived from the team key and passes every other frame on.
export function openWebSocketLink(options: LinkOptions, events: LinkEvents): CentralLink {
  const socket = new WebSocket(options.central);
  let told = false;
  const tellClosed = (cause: LinkClose): void => {
    if (told) return;
    told = true;
    events.closed(cause);
  };
  const livenessMs = options.livenessMs ?? LIVENESS_MS;
  // The monotonic clock: a step of the wall clock is neither silence nor news.
  // The verdict of the watchdog takes two ticks in a row that see the silence:
  // when this process stood still (a loaded machine, a laptop that slept), the
  // first tick after the stall runs before what the central sent meanwhile is
  // read from the socket, and a frame read between the two ticks clears the
  // count.
  let lastHeard = performance.now();
  let silentTicks = 0;
  const heard = (): void => {
    lastHeard = performance.now();
    silentTicks = 0;
  };
  socket.on('open', heard);
  socket.on('ping', heard);
  socket.on('pong', heard);
  // A handshake that never completes is silence too: a socket still
  // connecting after the window is terminated like an open one.
  const watchdog = setInterval(() => {
    if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
    const silence = performance.now() - lastHeard;
    if (silence < livenessMs) {
      silentTicks = 0;
      return;
    }
    silentTicks++;
    if (silentTicks < 2) return;
    options.log(`mesh: nothing heard from ${options.central} for ${Math.round(silence / 1000)} s; the connection is taken as lost`);
    socket.terminate();
  }, Math.max(50, Math.min(Math.floor(livenessMs / 4), 5_000)));
  watchdog.unref();
  socket.on('message', (data: RawData, isBinary: boolean) => {
    heard();
    if (isBinary) return;
    const frame = parseHubFrame(data.toString());
    if (!frame) return;
    if (frame.t === 'challenge') {
      socket.send(JSON.stringify({ t: 'hello', v: MESH_PROTOCOL_VERSION, machine: options.machineId, proof: helloProof(options.authKey, frame.challenge, options.machineId) }));
      return;
    }
    events.frame(frame);
  });
  socket.on('close', code => {
    clearInterval(watchdog);
    tellClosed(code === CLOSE_REPLACED ? { kind: 'replaced' } : { kind: 'lost', reason: `the connection closed (${code})` });
  });
  socket.on('error', error => options.log(`mesh: connection error: ${error.message}`));
  return {
    tellsPresence: true,
    send(to, id, box) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({ t: 'send', v: MESH_PROTOCOL_VERSION, to, id, box }));
      return true;
    },
    close() {
      clearInterval(watchdog);
      if (socket.readyState !== WebSocket.OPEN) {
        socket.terminate();
        return Promise.resolve();
      }
      return new Promise<void>(resolve => {
        socket.once('close', () => resolve());
        socket.close();
        setTimeout(resolve, CLOSE_WAIT_MS).unref();
      });
    },
  };
}

// The link an address calls for: a NATS server for nats:// and tls://, the
// central for ws:// and wss://.
export function openLinkFor(options: LinkOptions, events: LinkEvents): CentralLink {
  return centralKind(options.central) === 'nats' ? openNatsLink(options, events) : openWebSocketLink(options, events);
}
