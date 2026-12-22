import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createHash } from "node:crypto";
import { sign, signIn } from "#/controller/Web.ts";

const pds = "https://pds.test";
const elsewhere = "https://elsewhere.test";
const alice = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const mallory = "did:plc:mmmmmmmmmmmmmmmmmmmmmmmm";

/** Allowed as well, but at home on another account server. */
const moved = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

const homes: Readonly<Record<string, string>> = {
  [alice]: pds,
  [mallory]: pds,
  [moved]: elsewhere,
};

const key = Buffer.alloc(32, 7);

/** Account servers and the DID directory, as far as a sign-in asks them. `codes` names whom a code is for. */
const accountServers = () => {
  const pushed = new Map<string, URLSearchParams>();
  const codes = new Map<string, { readonly sub: string; readonly challenge: string }>();
  const live = new Set<string>();
  const asked: Array<string> = [];

  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    asked.push(`${request.method} ${url.host}${url.pathname}`);

    if (url.host === "plc.directory") {
      const did = decodeURIComponent(url.pathname.slice(1));

      return Response.json(
        {
          "@context": ["https://www.w3.org/ns/did/v1"],
          id: did,
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: homes[did],
            },
          ],
        },
        { headers: { "content-type": "application/did+ld+json" } },
      );
    }

    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
        return Response.json({ resource: url.origin, authorization_servers: [url.origin] });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/oauth/authorize`,
          token_endpoint: `${url.origin}/oauth/token`,
          pushed_authorization_request_endpoint: `${url.origin}/oauth/par`,
          revocation_endpoint: `${url.origin}/oauth/revoke`,
          require_pushed_authorization_requests: true,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          dpop_signing_alg_values_supported: ["ES256"],
          scopes_supported: ["atproto"],
          authorization_response_iss_parameter_supported: true,
          client_id_metadata_document_supported: true,
        });
      case "/oauth/par": {
        const uri = `urn:request:${pushed.size}`;
        pushed.set(uri, new URLSearchParams(await request.text()));

        return Response.json({ request_uri: uri, expires_in: 600 }, { status: 201 });
      }

      case "/oauth/token": {
        const form = new URLSearchParams(await request.text());
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");

        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");

        if (code?.challenge !== challenge || request.headers.get("dpop") === null)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        const refresh = `refresh-${codes.size}-${code.sub}`;
        live.add(refresh);

        return Response.json({
          access_token: "access",
          refresh_token: refresh,
          token_type: "DPoP",
          expires_in: 300,
          scope: "atproto",
          sub: code.sub,
        });
      }

      case "/oauth/revoke":
        live.delete(new URLSearchParams(await request.text()).get("token") ?? "");

        return new Response(null, { status: 200 });
      default:
        return new Response(null, { status: 404 });
    }
  };

  return {
    asked,
    live,
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      answer(
        input instanceof Request ? input : new Request(input.toString(), init),
      )) as typeof fetch,
    /** What the account server was asked for in the sign-in that sends the browser to `location`. */
    pushed: (location: string) =>
      pushed.get(new URL(location).searchParams.get("request_uri") ?? "") ?? new URLSearchParams(),
    /** `sub` signs in there, and the account server sends the browser back with these parameters. */
    approve(location: string, sub: string) {
      const request = this.pushed(location);
      const code = `code-${codes.size}-${sub}`;
      codes.set(code, { sub, challenge: request.get("code_challenge") ?? "" });

      return { code, state: request.get("state") ?? "", iss: new URL(location).origin };
    },
  };
};

/** The app at `https://calder.test/app`, which only `alice` and `moved` may open. */
const open = (origin = "https://calder.test") => {
  const servers = accountServers();

  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      signIn({
        app: new URL(`${origin}/app`),
        prefix: "/app",
        key,
        pds,
        users: [alice, moved],
      }),
      HttpRouter.add("GET", "/app/*", HttpServerResponse.text("the app")),
    ).pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch)(servers.fetch))),
    { disableLogger: true },
  );

  /** One browser: it keeps cookies, by name alone. */
  const browser = () => {
    const jar = new Map<string, string>();

    const get = async (path: string, params: Readonly<Record<string, string>> = {}) => {
      const search = new URLSearchParams(params).toString();

      const response = await handler(
        new Request(`${origin}${path}${search === "" ? "" : `?${search}`}`, {
          headers: { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") },
        }),
      );

      const cookies = response.headers.getSetCookie();

      for (const cookie of cookies) {
        const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];

        if (value === "") jar.delete(name);
        else jar.set(name, value);
      }

      return {
        status: response.status,
        location: response.headers.get("location") ?? "",
        cookies,
        clears: response.headers.get("clear-site-data"),
        text: await response.text(),
      };
    };

    return { get, jar, start: () => get("/app/auth/sign-in", { next: "/app/#/run/calder-1" }) };
  };

  return { servers, browser, dispose };
};

let app: ReturnType<typeof open>;

beforeEach(() => {
  app = open();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.dispose();
});

describe("signing in with an AT Protocol account", () => {
  it("opens the page someone asked for, and leaves no grant at the account server", async () => {
    const { get, jar } = app.browser();
    const gated = await get("/app/runs", { project: "calder" });
    expect(gated.status).toBe(401);
    expect(gated.text).toContain('href="/app/auth/sign-in?next=%2Fapp%2Fruns%3Fproject%3Dcalder"');

    const next = "/app/?project=calder#/run/calder-1";
    const started = await get("/app/auth/sign-in", { next });
    expect(started.location).toMatch(/^https:\/\/pds\.test\/oauth\/authorize\?/);
    expect(started.cookies).toEqual([
      expect.stringMatching(
        /^calder_sign_in=.*; Max-Age=600; Path=\/app\/auth; HttpOnly; Secure; SameSite=Lax$/,
      ),
    ]);

    const back = await get("/app/auth/callback", app.servers.approve(started.location, alice));
    expect(back).toMatchObject({ status: 302, location: next });
    expect(back.cookies[0]).toMatch(
      /^calder_session=.*; Max-Age=2592000; Path=\/app; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect([...jar.keys()]).toEqual(["calder_session"]);
    expect((await get("/app/runs")).text).toBe("the app");
    expect(app.servers.live).toEqual(new Set());

    expect(await get("/app/auth/sign-out")).toMatchObject({
      status: 302,
      location: "/",
      clears: '"cache"',
    });
    expect((await get("/app/runs")).status).toBe(401);
  });

  it("asks only who someone is, with PKCE and one redirect, and describes itself in public", async () => {
    const { get, start } = app.browser();
    const metadata = JSON.parse((await get("/app/auth/client-metadata.json")).text) as unknown;
    expect(metadata).toEqual({
      client_id: "https://calder.test/app/auth/client-metadata.json",
      client_name: "Calder",
      client_uri: "https://calder.test/app/",
      redirect_uris: ["https://calder.test/app/auth/callback"],
      scope: "atproto",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      application_type: "web",
      token_endpoint_auth_method: "none",
      dpop_bound_access_tokens: true,
    });

    const request = app.servers.pushed((await start()).location);
    expect(Object.fromEntries(request)).toMatchObject({
      client_id: "https://calder.test/app/auth/client-metadata.json",
      redirect_uri: "https://calder.test/app/auth/callback",
      scope: "atproto",
      response_type: "code",
      code_challenge_method: "S256",
    });
  });

  it("knows itself on a loopback address without a public document", async () => {
    const local = open("http://127.0.0.1:18111");
    const started = await local.browser().start();
    expect(local.servers.pushed(started.location).get("client_id")).toBe(
      "http://localhost?redirect_uri=http%3A%2F%2F127.0.0.1%3A18111%2Fapp%2Fauth%2Fcallback",
    );
    await local.dispose();
  });

  it("refuses an account that isn't configured, and leaves no grant of it either", async () => {
    const { get, jar, start } = app.browser();

    const back = await get(
      "/app/auth/callback",
      app.servers.approve((await start()).location, mallory),
    );

    expect(back).toMatchObject({
      status: 403,
      text: `pds.test signed you in as ${mallory}, who may not open Calder.`,
    });
    expect(jar.size).toBe(0);
    expect(app.servers.live).toEqual(new Set());
    expect((await get("/app/")).status).toBe(401);
  });

  it("refuses a DID that is at home on another account server, configured or not", async () => {
    const { get, jar, start } = app.browser();

    const back = await get(
      "/app/auth/callback",
      app.servers.approve((await start()).location, moved),
    );

    expect(back.status).toBe(502);
    expect(jar.has("calder_session")).toBe(false);
  });

  it("refuses an answer that names another issuer, or none", async () => {
    for (const change of [{ iss: elsewhere }, { iss: undefined }]) {
      const { get, jar, start } = app.browser();

      const { iss, ...rest } = {
        ...app.servers.approve((await start()).location, alice),
        ...change,
      };

      const back = await get("/app/auth/callback", iss === undefined ? rest : { ...rest, iss });
      expect(back.status).toBe(502);
      expect(jar.has("calder_session")).toBe(false);
    }

    expect(app.servers.asked).not.toContain("POST pds.test/oauth/token");
  });

  it("refuses a forged state, and one of another browser, before it asks anyone", async () => {
    const victim = app.browser();
    const attacker = app.browser();
    await victim.start();
    const theirs = app.servers.approve((await attacker.start()).location, alice);
    const asked = app.servers.asked.length;

    for (const params of [
      { ...theirs, state: "forged" },
      { code: theirs.code, iss: theirs.iss },
      theirs,
    ]) {
      const back = await victim.get("/app/auth/callback", params);
      expect(back.status).toBe(400);
    }

    // Nor without the cookie, or with one Calder didn't sign.
    expect((await app.browser().get("/app/auth/callback", theirs)).status).toBe(400);
    const forger = app.browser();
    const [body] = (attacker.jar.get("calder_sign_in") ?? "").split(".");
    forger.jar.set("calder_sign_in", `${body}.${"A".repeat(43)}`);
    expect((await forger.get("/app/auth/callback", theirs)).status).toBe(400);
    expect(app.servers.asked.length).toBe(asked);

    // None of it used up the sign-in it was about.
    expect((await attacker.get("/app/auth/callback", theirs)).status).toBe(302);
  });

  it("completes once: a replayed answer opens nothing, also with the cookie kept", async () => {
    const { get, jar, start } = app.browser();
    const answer = app.servers.approve((await start()).location, alice);
    const cookie = jar.get("calder_sign_in") ?? "";
    const both = await Promise.all([1, 2].map(() => get("/app/auth/callback", answer)));
    expect(both.map(({ status }) => status).toSorted()).toEqual([302, 400]);

    const replay = app.browser();
    replay.jar.set("calder_sign_in", cookie);
    expect((await replay.get("/app/auth/callback", answer)).status).toBe(400);
    expect(replay.jar.has("calder_session")).toBe(false);
  });

  it("expires after ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    const { get, jar, start } = app.browser();
    const answer = app.servers.approve((await start()).location, alice);
    const [body = ""] = (jar.get("calder_sign_in") ?? "").split(".");
    const started = JSON.parse(Buffer.from(body, "base64url").toString()) as { expires: number };
    vi.setSystemTime(started.expires);
    // The controller forgets it as well, whatever the cookie says.
    const later = app.browser();
    later.jar.set("calder_sign_in", sign(key, { ...started, expires: started.expires + 60_000 }));
    expect((await later.get("/app/auth/callback", answer)).status).toBe(400);

    const back = await get("/app/auth/callback", answer);
    expect(back).toMatchObject({
      status: 400,
      text: "This sign-in expired or was already used. Open https://calder.test/app to sign in again.",
    });
    expect(jar.has("calder_session")).toBe(false);
  });

  it("returns to the app and never to another site", async () => {
    for (const next of [
      "https://evil.test/app/",
      "//evil.test/app/",
      "/\\evil.test/app/",
      "/app/../other",
      "javascript:alert(1)",
    ]) {
      const { get } = app.browser();
      const started = await get("/app/auth/sign-in", { next });
      const back = await get("/app/auth/callback", app.servers.approve(started.location, alice));
      expect(back.location).toBe("/app/");
    }
  });

  it("ends the sessions people had with Gitea", async () => {
    const { get, jar } = app.browser();
    jar.set("calder_session", sign(key, { user: "schnau", expires: Date.now() + 60_000 }));
    expect((await get("/app/")).text).toContain('href="/app/auth/sign-in?next=%2Fapp%2F"');
    expect((await get("/app/rpc")).status).toBe(401);
  });

  it("turns people away while too many ask, instead of asking the account server for each", async () => {
    const starts = await Promise.all(Array.from({ length: 20 }, () => app.browser().start()));
    const statuses = Map.groupBy(starts, ({ status }) => status);
    expect(statuses.get(302)).toHaveLength(8);
    expect(statuses.get(503)).toHaveLength(12);
    expect((await app.browser().start()).status).toBe(302);
  });
});
