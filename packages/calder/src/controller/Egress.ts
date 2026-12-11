import type { Socket } from "bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chmodSync, chownSync, existsSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { EgressPolicy } from "#/Protocol.ts";
import * as Tunnel from "#/Tunnel.ts";
import { Config } from "./Config.ts";
import { workersGroup } from "./Jobs.ts";

const v4 = (address: string) => address.split(".").reduce((n, part) => n * 256 + Number(part), 0);

const v4Ranges: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
];

/**
 * The IPv4 address a canonical IPv6 one carries: IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`)
 * or IPv4-compatible (`::/96`).
 */
const carried = (canonical: string) => {
  const groups = /^(?:::ffff:|64:ff9b::|::)(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/.exec(canonical);

  if (groups === null) return undefined;
  const n = parseInt(groups[1] ?? "0", 16) * 65536 + parseInt(groups[2]!, 16);

  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
};

/**
 * Loopback, private, link-local, CGNAT (the Tailnet), multicast and reserved addresses. An IPv6 address
 * is compared in the URL parser's canonical form, without a zone id, so every notation of one address
 * gives one answer; anything that isn't an address counts as private.
 */
export const isPrivate = (address: string): boolean => {
  const bare = address.split("%")[0]!;

  if (isIP(bare) === 4) {
    const n = v4(bare);

    return v4Ranges.some(
      ([base, bits]) =>
        Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4(base) / 2 ** (32 - bits)),
    );
  }

  if (isIP(bare) !== 6) return true;
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const inner = carried(canonical);

  if (inner !== undefined) return isPrivate(inner);

  return (
    canonical === "::" ||
    /^f[cd]/.test(canonical) ||
    // Link-local, and the deprecated site-local fec0::/10.
    /^fe[89a-f]/.test(canonical) ||
    canonical.startsWith("ff") ||
    // Local-use NAT64 (RFC 8215), which a network may route anywhere.
    canonical.startsWith("64:ff9b:1:")
  );
};

/** One spelling per address: IPv6 in canonical form, and one that carries IPv4 as that IPv4. */
const normal = (address: string) => {
  const bare = address.split("%")[0]!;

  if (isIP(bare) !== 6) return bare;
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);

  return carried(canonical) ?? canonical;
};

/** An address as its width and number; IPv6 that carries IPv4 counts as that IPv4. */
const numeric = (address: string): { readonly bits: number; readonly n: bigint } | null => {
  const a = normal(address);

  if (isIP(a) === 4) return { bits: 32, n: BigInt(v4(a)) };

  if (isIP(a) !== 6) return null;
  const [head, tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");

  return {
    bits: 128,
    n: [...left, ...zeros, ...right].reduce(
      (n, group) => (n << 16n) + BigInt(parseInt(group, 16)),
      0n,
    ),
  };
};

/** Whether `address` lies in `network`, an `address/prefix` as `os.networkInterfaces` gives it. */
export const within = (address: string, network: string) => {
  const [base = "", prefix] = network.split("/");
  const a = numeric(address);
  const b = numeric(base);

  if (a === null || b === null || a.bits !== b.bits) return false;
  // A base that carries IPv4 in IPv6 (`::ffff:10.0.0.0/104`) counts its prefix over 128 bits.
  const bits = Number(prefix) - (b.bits === 32 && isIP(base.split("%")[0]!) === 6 ? 96 : 0);
  const shift = BigInt(b.bits - Math.min(b.bits, Math.max(0, bits)));

  return a.n >> shift === b.n >> shift;
};

/**
 * The networks the proxy host's interfaces sit on. A connection into one stays on the host or its LAN
 * however public the address is: the host's own address reaches services that listen on every interface,
 * such as the controller's sign-in-free `/rpc`, and a LAN with global IPv6 (m1's) holds the home's devices.
 * The agent's firewall rules (calder-sandbox pf) cover the job users, not the agent that opens the tunnel.
 * An interface without a netmask still counts with its own address.
 */
export const ownNetworks = (): ReadonlyArray<string> =>
  Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => entry.cidr ?? `${entry.address}/${entry.family === "IPv4" ? 32 : 128}`);

/** `*.example.org` matches subdomains, anything else the exact host. `admit` reads `*` itself. */
export const allowed = (host: string, patterns: ReadonlyArray<string>) =>
  patterns.some((p) => (p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p));

/** The private addresses a reached host may resolve to (`admit`): the Tailnet's, Tailscale's ranges. */
const tailnet: ReadonlyArray<string> = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];

/** The ports a host that only `*` admits may use: the web's, which every download needs. */
const anyHostPorts: ReadonlySet<number> = new Set([80, 443]);

/**
 * Whether the proxy admits `host:port` only for TLS that asks for `host` (`serverName`): a host of the job's
 * `reach` on port 443, which no other list admits.
 */
export const reached = (host: string, port: number, egress: EgressPolicy) =>
  port === 443 &&
  allowed(host, egress.reach ?? []) &&
  !egress.allowPrivate.includes(`${host}:${port}`);

/**
 * Why the proxy refuses `host:port`, or null. Without `addresses` it checks only the lists, before the
 * proxy resolves the host. A host in `allow` may resolve only to public addresses outside the proxy
 * host's own networks (`own`); a host that only `*` admits, only on ports 80 and 443. An entry of `allowPrivate`
 * names one host and port exactly (`git.schnau.dev:443`), which may resolve to any address: the forge on
 * the Tailnet shares its address with every other port of its host. A host of `reach` may resolve to a
 * Tailnet address on port 443 (`reached`), but to no other private one nor the proxy host's own networks.
 */
export const admit = (
  host: string,
  port: number,
  addresses: ReadonlyArray<string> | undefined,
  egress: EgressPolicy,
  own: ReadonlyArray<string> = [],
): { readonly status: string; readonly reason: string } | null => {
  const listed = egress.allowPrivate.includes(`${host}:${port}`);
  const anywhere = listed || reached(host, port, egress);
  const anyHost = egress.allow.includes("*") && anyHostPorts.has(port);

  if (!anywhere && !anyHost && !allowed(host, egress.allow))
    return { status: "403 Not On The Allowlist", reason: "not on the allowlist" };

  if (addresses === undefined) return null;

  if (addresses.length === 0) return { status: "502 Unknown Host", reason: "unknown host" };

  if (!anywhere && addresses.some(isPrivate))
    return { status: "403 Private Address", reason: "private address" };

  // DNS decides where a reached host points, and a pull request's preview job may hold a token that writes
  // its zone: it may name the Tailnet, but no other private address, such as an agent's LAN or a cloud's
  // metadata service, nor (below) the proxy host's own networks.
  if (
    !listed &&
    anywhere &&
    addresses.some((a) => isPrivate(a) && !tailnet.some((n) => within(a, n)))
  )
    return { status: "403 Private Address", reason: "a private address off the Tailnet" };

  if (!listed && addresses.some((a) => own.some((network) => within(a, network))))
    return { status: "403 Private Address", reason: "this host's own network" };

  return null;
};

/** The host and port of a CONNECT request line, or null for anything else or a port outside 1-65535. */
export const connectTarget = (line: string) => {
  const [method, target] = line.split(" ");
  const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(target ?? "");

  if (method !== "CONNECT" || match === null) return null;
  const port = Number(match[2]);

  return port >= 1 && port <= 65535 ? { host: match[1]!.toLowerCase(), port } : null;
};

/** How much of a ClientHello the proxy reads for its server name: Chromium's, with post-quantum key shares, is under 2 KiB. */
const helloLimit = 16384;

/**
 * The server name a TLS ClientHello at the start of `bytes` asks for: undefined while it is incomplete,
 * null for anything else, such as no TLS, no name or more than one, or a hello larger than `helloLimit`.
 * The hello may span records.
 */
export const serverName = (bytes: Uint8Array): string | null | undefined => {
  const fragments: Array<Uint8Array> = [];
  let size = 0;
  let at = 0;
  // The hello's whole length with its 4-byte header, once that header arrived.
  let need: number | undefined;

  while (need === undefined || size < need) {
    // Empty records could make the hello's headers outgrow it.
    if (at > 2 * helloLimit) return null;

    if (bytes.length < at + 5) return undefined;

    if (bytes[at] !== 0x16) return null;
    const length = (bytes[at + 3]! << 8) | bytes[at + 4]!;

    if (bytes.length < at + 5 + length) return undefined;
    fragments.push(bytes.subarray(at + 5, at + 5 + length));
    size += length;
    at += 5 + length;

    if (need === undefined && size >= 4) {
      const head = Buffer.concat(fragments);

      if (head[0] !== 0x01) return null;
      need = 4 + ((head[1]! << 16) | (head[2]! << 8) | head[3]!);

      if (need > helloLimit) return null;
    }
  }

  return nameIn(Buffer.concat(fragments).subarray(4, need));
};

/** The one host name of a ClientHello body's server_name extension, or null. */
const nameIn = (body: Uint8Array): string | null => {
  const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  let at = 2 + 32;

  if (view.length < at + 1) return null;
  at += 1 + view[at]!;

  if (view.length < at + 2) return null;
  at += 2 + view.readUInt16BE(at);

  if (view.length < at + 1) return null;
  at += 1 + view[at]!;

  if (view.length < at + 2) return null;
  const end = at + 2 + view.readUInt16BE(at);
  at += 2;

  if (end > view.length) return null;

  while (at + 4 <= end) {
    const type = view.readUInt16BE(at);
    const size = view.readUInt16BE(at + 2);
    const data = at + 4;
    at = data + size;

    if (at > end) return null;

    if (type !== 0) continue;

    if (size < 2) return null;
    const names: Array<string> = [];
    let n = data + 2;
    const last = data + 2 + view.readUInt16BE(data);

    if (last !== at) return null;

    while (n + 3 <= last) {
      const kind = view[n]!;
      const len = view.readUInt16BE(n + 1);

      if (n + 3 + len > last) return null;

      if (kind === 0) names.push(view.toString("latin1", n + 3, n + 3 + len).toLowerCase());
      n += 3 + len;
    }

    return names.length === 1 ? names[0]! : null;
  }

  return null;
};

interface Client extends Tunnel.End {
  head: Array<Uint8Array>;
  decided: boolean;
  /** Bytes queued in `early` while the upstream connects. */
  earlyBytes: number;
  /**
   * A connected upstream that waits for the client's ClientHello to ask for `host` before the two are
   * linked (`reached`).
   */
  hello: { readonly host: string; readonly upstream: Socket<Tunnel.End> } | null;
}

/**
 * How much a client may send after its CONNECT before the upstream is linked: the proxy's memory, outside
 * the worker unit's limit. Clients wait for the 200 before they send, so there is little to keep.
 */
const earlyLimit = 1024 ** 2;

/**
 * The first of `addresses` that takes the connection. A host may resolve to IPv6 first where only IPv4
 * gets out, such as from an agent whose host rejects IPv6 for its jobs to keep them off the LAN.
 */
const connectAny = async (addresses: ReadonlyArray<string>, port: number) => {
  for (const hostname of addresses) {
    const upstream = await Bun.connect<Tunnel.End>({
      hostname,
      port,
      data: Tunnel.end(),
      socket: Tunnel.handlers,
    }).catch(() => null);

    if (upstream !== null) return upstream;
  }

  return null;
};

const refuse = (socket: Socket<Client>, status: string) => {
  socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
};

/**
 * The only way out for sandboxed workers (pull-request runs, `PrivateNetwork=yes`): an HTTP CONNECT
 * proxy on the unix socket `path` that reaches allowlisted hosts (`admit`), a host of `reach` only once
 * the client's ClientHello asks for it. Workers bridge it to a
 * loopback port inside their network namespace. `log` hears every refusal of a listed host's address
 * and of an unlisted host. Closes with the scope.
 */
export const serve = (path: string, egress: EgressPolicy, log: (message: string) => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (existsSync(path)) rmSync(path);

      const open = async (socket: Socket<Client>, host: string, port: number) => {
        const unlisted = admit(host, port, undefined, egress);

        if (unlisted !== null) {
          log(`egress refused ${host}:${port}: ${unlisted.reason}`);

          return refuse(socket, unlisted.status);
        }

        const addresses =
          isIP(host) !== 0
            ? [host]
            : (await Bun.dns.lookup(host, {}).catch(() => [])).map((a) => a.address);

        // Read after the lookup, so the check sees the interfaces as they are when it dials. A host always
        // has its loopback, so an empty list means the read failed, and nothing goes out on it.
        const own = ownNetworks();

        if (own.length === 0) return refuse(socket, "502 No Interfaces");
        const refused = admit(host, port, addresses, egress, own);

        if (refused !== null) {
          if (refused.status !== "502 Unknown Host")
            log(`egress refused ${host}:${port}: ${refused.reason}`);

          return refuse(socket, refused.status);
        }

        const upstream = await connectAny(addresses, port);

        if (upstream === null) return refuse(socket, "502 Connect Failed");

        // The client left while the proxy resolved and dialled: nothing would close the upstream.
        if (socket.data.gone) return void upstream.end();
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

        if (!reached(host, port, egress)) return Tunnel.link(socket, upstream);
        socket.data.hello = { host, upstream };
        verify(socket);
      };

      /**
       * Links a client that waits for its ClientHello (`hello`) once the hello asks for the host it connected
       * to, and closes both ends once it asks for another or isn't one.
       */
      const verify = (socket: Socket<Client>) => {
        const hello = socket.data.hello;

        if (hello === null) return;
        // A hello the parser didn't foresee counts as none.
        let name: string | null | undefined;

        try {
          name = serverName(Buffer.concat(socket.data.early));
        } catch {
          name = null;
        }

        if (name === undefined) return;
        socket.data.hello = null;

        if (name === hello.host) return Tunnel.link(socket, hello.upstream);
        log(
          `egress refused ${hello.host}:443: its TLS asked for ${name ?? "no single server name"}`,
        );
        hello.upstream.end();
        socket.end();
      };

      return Bun.listen<Client>({
        unix: path,
        socket: {
          ...Tunnel.handlers,
          open(socket) {
            socket.data = {
              ...Tunnel.end(),
              head: [],
              decided: false,
              earlyBytes: 0,
              hello: null,
            };
          },
          close(socket) {
            socket.data.hello?.upstream.end();
            Tunnel.handlers.close(socket);
          },
          data(socket, chunk) {
            if (socket.data.decided) {
              if (
                socket.data.peer === null &&
                (socket.data.earlyBytes += chunk.length) > earlyLimit
              )
                return void socket.end();
              Tunnel.handlers.data(socket, chunk);

              return verify(socket);
            }

            socket.data.head.push(chunk);
            const buffered = Buffer.concat(socket.data.head);
            const split = buffered.indexOf("\r\n\r\n");

            if (split === -1) {
              if (buffered.length > 16384) refuse(socket, "431 Request Header Fields Too Large");

              return;
            }

            socket.data.decided = true;

            if (buffered.length > split + 4) socket.data.early.push(buffered.subarray(split + 4));

            const line = buffered.subarray(0, split).toString("latin1").split("\r\n")[0]!;
            const target = connectTarget(line);

            if (target === null)
              return refuse(
                socket,
                line.startsWith("CONNECT ") ? "400 Bad Target" : "405 Only CONNECT",
              );
            // A failure the checks didn't foresee closes this tunnel, not the whole proxy.
            open(socket, target.host, target.port).catch(() =>
              refuse(socket, "502 Connect Failed"),
            );
          },
        },
      });
    }),
    (server) => Effect.sync(() => server.stop(true)),
  );

/** The controller's egress proxy, `egress.sock` in its runtime directory, for its local sandboxed workers. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* Config;

    if (config.egress === null) return;
    const services = yield* Effect.context();
    const path = join(config.runtimeDir, "egress.sock");
    yield* serve(
      path,
      config.egress,
      (message) => void Effect.runForkWith(services)(Effect.logInfo(message)),
    );
    chmodSync(path, 0o660);
    const group = workersGroup(config.jobs.mode);

    if (group !== undefined) chownSync(path, process.getuid!(), group);
  }),
);
