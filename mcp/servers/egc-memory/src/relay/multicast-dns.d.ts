// The shape of the multicast-dns module as the relay uses it: the module
// ships no types of its own, and bonjour-service, which depends on it,
// keeps its own copy private.
declare module 'multicast-dns' {
  export interface DnsRecord {
    name: string;
    type: string;
    ttl?: number;
    class?: string;
    data?: unknown;
  }

  export interface DnsPacket {
    id?: number;
    type?: string;
    flags?: number;
    questions?: DnsRecord[];
    answers?: DnsRecord[];
    additionals?: DnsRecord[];
  }

  export interface RemoteInfo {
    address: string;
    port: number;
    family?: string;
    size?: number;
  }

  export interface MulticastDnsOptions {
    port?: number;
    ip?: string;
    interface?: string;
    reuseAddr?: boolean;
    loopback?: boolean;
    multicast?: boolean;
    ttl?: number;
  }

  export interface MulticastDns {
    on(event: 'query' | 'response' | 'packet', listener: (packet: DnsPacket, rinfo: RemoteInfo) => void): this;
    on(event: 'error' | 'warning', listener: (error: Error) => void): this;
    on(event: 'ready' | 'networkInterface', listener: () => void): this;
    query(packet: DnsPacket | string, rinfo?: RemoteInfo | null, callback?: (error?: Error | null) => void): void;
    respond(packet: DnsPacket | DnsRecord[], rinfo?: RemoteInfo | null, callback?: (error?: Error | null) => void): void;
    destroy(callback?: () => void): void;
  }

  function multicastDns(options?: MulticastDnsOptions): MulticastDns;
  export = multicastDns;
}
