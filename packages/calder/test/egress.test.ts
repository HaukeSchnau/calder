import { describe, expect, it } from "@effect/vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { connect } from "node:tls";
import { promisify } from "node:util";
import {
  admit,
  allowed,
  connectTarget,
  isPrivate,
  ownNetworks,
  reached,
  serverName,
  within,
} from "#/controller/Egress.ts";
import { environment } from "#/worker/Egress.ts";

describe("Egress", () => {
  it("refuses private, Tailnet and loopback addresses", () => {
    for (const address of [
      "10.1.2.3",
      "100.101.2.3",
      "127.0.0.1",
      "169.254.169.254",
      "172.20.0.1",
      "192.168.1.1",
      "::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "::ffff:10.0.0.1",
      "::ffff:a00:1",
      "64:ff9b::a00:1",
      "64:ff9b::10.0.0.1",
      "0:0:0:0:0:0:0:1",
      "::a00:1",
      "fe80::1%eth0",
    ]) {
      expect(isPrivate(address), address).toBe(true);
    }

    for (const address of [
      "104.16.0.35",
      "140.82.121.4",
      "2606:4700::6810:84e5",
      "100.128.0.1",
      "172.32.0.1",
      "::ffff:6810:23",
      "64:ff9b::6810:23",
    ]) {
      expect(isPrivate(address), address).toBe(false);
    }
  });

  it("matches exact hosts and subdomain wildcards", () => {
    const allow = ["registry.npmjs.org", "*.githubusercontent.com"];
    expect(allowed("registry.npmjs.org", allow)).toBe(true);
    expect(allowed("objects.githubusercontent.com", allow)).toBe(true);
    expect(allowed("githubusercontent.com", allow)).toBe(false);
    expect(allowed("evil-registry.npmjs.org", allow)).toBe(false);
  });

  it("admits a host and port listed for private addresses on any address, and others only on public ones", () => {
    const egress = { allow: ["registry.npmjs.org"], allowPrivate: ["git.schnau.dev:443"] };
    // Gitea's npm registry for @schnau packages: listed only in allowPrivate, on the Tailnet.
    expect(admit("git.schnau.dev", 443, undefined, egress)).toBeNull();
    expect(admit("git.schnau.dev", 443, ["100.118.194.2"], egress)).toBeNull();
    expect(admit("registry.npmjs.org", 443, ["104.16.0.35"], egress)).toBeNull();
    expect(admit("registry.npmjs.org", 443, ["10.0.0.5"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(admit("example.org", 443, undefined, egress)).toMatchObject({
      status: "403 Not On The Allowlist",
    });
    expect(admit("git.schnau.dev", 443, [], egress)).toMatchObject({ status: "502 Unknown Host" });
    // The forge's host on another port, and another host of its domain, stay closed.
    expect(admit("git.schnau.dev", 22, ["100.118.194.2"], egress)).toMatchObject({
      status: "403 Not On The Allowlist",
    });
    expect(
      admit("evil.git.schnau.dev", 443, ["100.118.194.2"], {
        ...egress,
        allowPrivate: ["*.git.schnau.dev:443"],
      }),
    ).toMatchObject({ status: "403 Not On The Allowlist" });
  });

  it("admits any public host on the web's ports with `*`, and still no private address unless listed", () => {
    const egress = { allow: ["*", "github.com"], allowPrivate: ["git.schnau.dev:443"] };
    expect(admit("pkgs.superlogical.com", 443, undefined, egress)).toBeNull();
    expect(admit("pkgs.superlogical.com", 443, ["104.21.1.1"], egress)).toBeNull();
    expect(admit("example.org", 80, ["93.184.215.14"], egress)).toBeNull();
    // A host only `*` admits gets no other port, so no SMTP; a host listed by name keeps every port.
    expect(admit("mail.example.org", 25, undefined, egress)).toMatchObject({
      status: "403 Not On The Allowlist",
    });
    expect(admit("github.com", 22, ["140.82.121.3"], egress)).toBeNull();
    // The Tailnet, the home LAN and loopback stay closed, by name or by a public name that resolves there.
    expect(admit("tower", 443, ["100.109.54.100"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(admit("fritz.box", 80, ["192.168.178.1"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(admit("rebind.example.org", 443, ["104.21.1.1", "127.0.0.1"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(admit("git.schnau.dev", 443, ["100.118.194.2"], egress)).toBeNull();
  });

  it("refuses the proxy host's own networks: its public address, its neighbours and a LAN's global IPv6", () => {
    const egress = { allow: ["*"], allowPrivate: [] };
    // srv-2's public IPv4 and IPv6, and a home LAN's global IPv6 prefix as m1 sees it.
    const own = ["37.120.187.196/22", "2a03:4000:6:1::1/64", "2a02:8109:aa00:1b00::25/64"];
    const refused = { status: "403 Private Address", reason: "this host's own network" };
    expect(admit("srv-2.example.org", 443, ["37.120.187.196"], egress, own)).toEqual(refused);
    expect(admit("srv-2.example.org", 443, ["::ffff:37.120.187.196"], egress, own)).toEqual(
      refused,
    );
    expect(admit("neighbour.example.org", 443, ["37.120.184.10"], egress, own)).toEqual(refused);
    expect(admit("srv-2.example.org", 443, ["2a03:4000:6:1:0:0:0:abcd"], egress, own)).toEqual(
      refused,
    );
    expect(
      admit("tower.attacker.example", 443, ["2a02:8109:aa00:1b00:1c2e:ff:fe00:42"], egress, own),
    ).toEqual(refused);
    expect(
      admit("example.org", 443, ["93.184.215.14", "2a03:4000:6:2::1"], egress, own),
    ).toBeNull();
    expect(within("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(within("::ffff:10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(within("2a02:8109:aa00:1b01::1", "2a02:8109:aa00:1b00::25/64")).toBe(false);
    // A base carrying IPv4 counts its prefix over 128 bits; an address-only entry covers just itself.
    expect(within("10.0.0.7", "::ffff:10.0.0.1/120")).toBe(true);
    expect(within("10.0.1.7", "::ffff:10.0.0.1/120")).toBe(false);
    expect(within("37.120.187.196", "37.120.187.196/32")).toBe(true);
    expect(within("37.120.187.197", "37.120.187.196/32")).toBe(false);
    expect(within("2a03:4000:6:1::1", "2a03:4000:6:1::1/128")).toBe(true);
    // The real list holds this host's loopback network, whatever else it has.
    expect(ownNetworks().some((network) => within("127.0.0.1", network))).toBe(true);
  });

  it("refuses local-use NAT64 and site-local IPv6, and passes the well-known NAT64 prefix by its IPv4", () => {
    expect(isPrivate("64:ff9b:1::a00:1")).toBe(true);
    expect(isPrivate("fec0::1")).toBe(true);
    expect(isPrivate("64:ff9b::808:808")).toBe(false);
    expect(isPrivate("64:ff9b::a00:5")).toBe(true);
  });

  it("admits a host the job reaches on any address, on port 443 only", () => {
    const egress = {
      allow: ["*"],
      allowPrivate: ["git.schnau.dev:443"],
      reach: ["*.studienbuch.schnau.dev"],
    };

    expect(admit("pr-7.studienbuch.schnau.dev", 443, ["100.110.63.61"], egress)).toBeNull();
    expect(reached("pr-7.studienbuch.schnau.dev", 443, egress)).toBe(true);
    // Any other port is the web's for a public address only, as `*` admits it.
    expect(admit("pr-7.studienbuch.schnau.dev", 80, ["100.110.63.61"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(reached("pr-7.studienbuch.schnau.dev", 80, egress)).toBe(false);
    // Where DNS points it decides nothing beyond the Tailnet: no LAN of the agent's, no metadata service.
    const own = ["192.168.178.20/24", "100.109.54.100/32", "127.0.0.1/8"];

    for (const address of [
      "192.168.178.1",
      "10.8.0.1",
      "fd00::1",
      "169.254.169.254",
      "127.0.0.1",
      "::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ])
      expect(
        admit("pr-7.studienbuch.schnau.dev", 443, [address], egress, own),
        address,
      ).toMatchObject({
        status: "403 Private Address",
      });
    expect(admit("pr-7.studienbuch.schnau.dev", 443, ["100.110.63.61"], egress, own)).toBeNull();
    expect(admit("files.schnau.dev", 443, ["100.110.63.61"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    expect(admit("studienbuch.schnau.dev", 443, ["100.110.63.61"], egress)).toMatchObject({
      status: "403 Private Address",
    });
    // The forge is listed for itself, so its TLS goes unchecked as before.
    expect(reached("git.schnau.dev", 443, { ...egress, reach: ["git.schnau.dev"] })).toBe(false);
    // A controller from before `reach` sends none.
    expect(reached("pr-7.studienbuch.schnau.dev", 443, { allow: [], allowPrivate: [] })).toBe(
      false,
    );
  });

  it("reads the one server name of a ClientHello, also across records, and nothing else", async () => {
    const hello = await clientHello("pr-7.studienbuch.schnau.dev");
    expect(serverName(hello)).toBe("pr-7.studienbuch.schnau.dev");

    for (let cut = 0; cut < hello.length; cut += 97)
      expect(serverName(hello.subarray(0, cut))).toBeUndefined();

    // The same hello in records of 100 bytes.
    const body = hello.subarray(5);
    const records = [];

    for (let at = 0; at < body.length; at += 100) {
      const fragment = body.subarray(at, at + 100);
      records.push(Buffer.from([0x16, 0x03, 0x01, fragment.length >> 8, fragment.length & 255]));
      records.push(fragment);
    }

    const split = Buffer.concat(records);
    expect(serverName(split)).toBe("pr-7.studienbuch.schnau.dev");
    expect(serverName(split.subarray(0, split.length - 1))).toBeUndefined();

    expect(serverName(Buffer.from("GET / HTTP/1.1\r\nHost: files.schnau.dev\r\n\r\n"))).toBeNull();
    expect(serverName(await clientHello(undefined))).toBeNull();
    // Two names in the extension's 30 bytes: "files.dev." and the 14 bytes after it.
    const twice = Buffer.from(hello);
    const list = twice.indexOf("pr-7.studienbuch.schnau.dev") - 5;
    expect(twice.readUInt16BE(list)).toBe(3 + 27);
    twice.writeUInt16BE(10, list + 3);
    twice.write("files.dev.", list + 5, "latin1");
    twice[list + 15] = 0;
    twice.writeUInt16BE(14, list + 16);
    expect(serverName(twice)).toBeNull();

    // A hello whose last extension, server_name, is one byte: too short for its list's length.
    const minimal = Buffer.concat([
      Buffer.from([0x03, 0x03]),
      Buffer.alloc(32),
      Buffer.from([0x00, 0x00, 0x02, 0x13, 0x01, 0x01, 0x00]),
      Buffer.from([0x00, 0x05, 0x00, 0x00, 0x00, 0x01, 0x00]),
    ]);

    const handshake = Buffer.concat([Buffer.from([0x01, 0x00, 0x00, minimal.length]), minimal]);

    const short = Buffer.concat([
      Buffer.from([0x16, 0x03, 0x01, 0x00, handshake.length]),
      handshake,
    ]);

    expect(serverName(short)).toBeNull();
  });

  it("reads a CONNECT line's host and port, and nothing outside ports 1 to 65535", () => {
    expect(connectTarget("CONNECT Example.org:443 HTTP/1.1")).toEqual({
      host: "example.org",
      port: 443,
    });
    expect(connectTarget("CONNECT [2606:4700::1]:443 HTTP/1.1")).toEqual({
      host: "2606:4700::1",
      port: 443,
    });

    for (const port of ["0", "65536", "99999", "443443"])
      expect(connectTarget(`CONNECT example.org:${port} HTTP/1.1`)).toBeNull();
    expect(connectTarget("GET http://example.org/ HTTP/1.1")).toBeNull();
  });
});

/** The first bytes a TLS client sends for `servername`: its ClientHello. */
const clientHello = (servername: string | undefined) =>
  new Promise<Buffer>((resolve, reject) => {
    const server = createServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        resolve(chunk);
        socket.destroy();
        server.close();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const tls = connect({ host: "127.0.0.1", port, ...(servername ? { servername } : {}) });
      tls.on("error", () => {});
      tls.on("close", () => {});
      setTimeout(() => reject(new Error("no hello")), 5000).unref();
    });
  });

/**
 * A test's server on port 0, which listens on the wildcard address, asked by that address as Effect's
 * `HttpServer.formatAddress` gives it (`http://[::]:<port>`), by `0.0.0.0` and by `[::1]`.
 */
const client = `
import http from "node:http"
const server = http.createServer((_, res) => res.end("direct"))
await new Promise((resolve) => server.listen(0, resolve))
const viaHttp = (url) => new Promise((resolve) => http.get(url, (res) => res.setEncoding("utf8").on("data", resolve)).on("error", (e) => resolve(e.code)))
const seen = {}
for (const host of ["[::]", "0.0.0.0", "[::1]"]) {
  const url = \`http://\${host}:\${server.address().port}/\`
  seen[host] = { fetch: await fetch(url).then((r) => r.text(), (e) => e.cause?.code ?? e.message), http: await viaHttp(url) }
}
server.close()
console.log(JSON.stringify(seen))
`;

describe("a sandboxed job's proxy environment", () => {
  it("leaves out a server the job started itself, by its wildcard and loopback addresses", async () => {
    // Drops what reaches it, so a request that goes through it fails at once.
    const proxy = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));

    try {
      const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "--eval", client],
        { env: environment(url) },
      );

      const direct = { fetch: "direct", http: "direct" };
      expect(JSON.parse(stdout)).toEqual({ "[::]": direct, "0.0.0.0": direct, "[::1]": direct });
    } finally {
      proxy.close();
    }
  });
});
