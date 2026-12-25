import { BunHttpServer } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config } from "./Config.ts";
import { pages, serve, uiRpc } from "./Http.ts";
import * as Operator from "./Operator.ts";
import * as SignIn from "./SignIn.ts";
import * as Ui from "./Ui.ts";

const sessionCookie = "calder_session";
const stateCookie = "calder_sign_in";
const sessionDays = 30;

/** `<payload>.<signature>`, both base64url: the payload as JSON, signed with HMAC-SHA256. */
export const sign = (key: Buffer, payload: unknown): string => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");

  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
};

/** The payload of a value `sign` made with `key` whose `expires` (ms) hasn't passed, else undefined. */
export const verify = <A extends { readonly expires: number }>(
  key: Buffer,
  value: string | undefined,
  now: number,
) => {
  const [body, signature] = (value ?? "").split(".");

  if (body === undefined || signature === undefined) return undefined;
  const expected = createHmac("sha256", key).update(body).digest();
  const given = Buffer.from(signature, "base64url");

  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as A;

  return payload.expires > now ? payload : undefined;
};

export interface Session {
  /** The account's DID. */
  readonly user: string;
  readonly expires: number;
}

/** What the browser that started a sign-in keeps until it comes back. */
interface Started {
  readonly browser: string;
  readonly next: string;
  readonly expires: number;
}

/**
 * What the gate does with a request under `prefix`: sign-in routes and people with a session of an
 * allowed user pass, a page someone opens without one goes to sign-in, and anything else is refused. Only the
 * app's own page opens a WebSocket.
 */
export const admit = (options: {
  readonly prefix: string;
  readonly path: string;
  readonly method: string;
  /** The request's `Sec-Fetch-Mode`, which a browser sends. */
  readonly mode: string | undefined;
  /** Whether the request opens a WebSocket. By its header, since the router takes a path in several spellings. */
  readonly socket: boolean;
  /** The request's `Origin`, which a browser sends as it opens a WebSocket, and the app's. */
  readonly from: string | undefined;
  readonly origin: string;
  readonly session: Session | undefined;
  readonly users: ReadonlyArray<string>;
}): "pass" | "sign-in" | "refuse" => {
  if (options.socket && options.from !== options.origin) return "refuse";

  if (options.path.startsWith(`${options.prefix}/auth/`)) return "pass";

  if (options.session !== undefined && options.users.includes(options.session.user)) return "pass";

  // An image or a script would open a sign-in nobody sees, in place of the one its page is in.
  const page =
    options.method === "GET" &&
    options.path !== `${options.prefix}/rpc` &&
    (options.mode === undefined || options.mode === "navigate");

  return page ? "sign-in" : "refuse";
};

const isPath = (path: string): path is `/${string}` => path.startsWith("/") && path.length > 1;

/** Where sign-in returns to: a path of the UI, never another site. */
const nextOf = (prefix: string, next: string | null) => {
  const url = URL.parse(next ?? "", "http://calder");

  return url?.origin === "http://calder" && url.pathname.startsWith(`${prefix}/`)
    ? `${url.pathname}${url.search}${url.hash}`
    : `${prefix}/`;
};

/**
 * Goes on to sign-in with the page's whole address: a run's is `#/run/<id>`, which browsers don't send, and
 * which the account server's own pages would lose.
 */
const signInPage = (prefix: string, asked: URL) => {
  const signIn = `${prefix}/auth/sign-in?next=`;

  return HttpServerResponse.html(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Calder</title>
<script>
location.replace("${signIn}" + encodeURIComponent(location.pathname + location.search + location.hash));
</script>
<noscript><a href="${signIn}${encodeURIComponent(asked.pathname + asked.search)}">Sign in to Calder</a></noscript>
</html>
`).pipe(HttpServerResponse.setStatus(401));
};

/** The key that signs sessions, made once and kept with the controller's state so restarts keep sessions. */
const sessionKey = (stateDir: string) => {
  const path = join(stateDir, "web-session.key");

  if (!existsSync(path)) writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });

  return readFileSync(path);
};

/** Lets through what `admit` passes, under `prefix`, and sends to sign-in or refuses the rest. */
export const gate = (options: {
  readonly origin: string;
  readonly prefix: `/${string}`;
  readonly key: Buffer;
  readonly users: ReadonlyArray<string>;
}) =>
  HttpRouter.middleware(
    (app) =>
      Effect.gen(function* () {
        const { prefix } = options;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://calder");

        // The UI's page finds its assets and RPC next to it, so it must end in a slash.
        if (url.pathname === prefix) return HttpServerResponse.redirect(`${prefix}/${url.search}`);
        const session = verify<Session>(options.key, request.cookies[sessionCookie], Date.now());

        switch (
          admit({
            prefix,
            path: url.pathname,
            method: request.method,
            mode: request.headers["sec-fetch-mode"],
            socket: request.headers["upgrade"] !== undefined,
            from: request.headers["origin"],
            origin: options.origin,
            session,
            users: options.users,
          })
        ) {
          case "pass":
            return yield* app;
          case "sign-in":
            return signInPage(prefix, url);
          case "refuse":
            return HttpServerResponse.text("Sign in to Calder first.", { status: 401 });
        }
      }),
    { global: true },
  );

/**
 * Outputs stay on the private network: `<prefix>/outputs/*` sends people to the same path at the
 * controller's private `url` instead of serving it.
 */
export const outputs = (prefix: `/${string}`, url: string) =>
  HttpRouter.add("GET", `${prefix}/outputs/*`, (request) => {
    const asked = new URL(request.url, "http://calder");
    const path = `${asked.pathname.slice(prefix.length + 1)}${asked.search}`;

    return Effect.succeed(
      HttpServerResponse.redirect(new URL(path, url.replace(/\/?$/, "/")).href),
    );
  });

/**
 * Sign-in for the app at `app`, and the gate in front of everything else under its path. People sign in at
 * the account server `pds`, and the accounts `users`, by DID, get a session.
 */
export const signIn = (options: {
  readonly app: URL;
  readonly prefix: `/${string}`;
  readonly key: Buffer;
  readonly pds: string;
  readonly users: ReadonlyArray<string>;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { app, prefix, key, users } = options;
      const { host } = new URL(options.pds);

      const accounts = SignIn.make({
        app: `${app.origin}${prefix}`,
        pds: options.pds,
        fetch: yield* FetchHttpClient.Fetch,
      });

      const cookie = {
        httpOnly: true,
        secure: app.protocol === "https:",
        sameSite: "lax" as const,
      };

      const urlOf = (request: HttpServerRequest.HttpServerRequest) =>
        new URL(request.url, app.origin);

      const clear = (name: string, path: string) =>
        HttpServerResponse.setCookieUnsafe(name, "", { ...cookie, path, maxAge: 0 });

      const again = `Open ${app.href} to sign in again.`;

      const failed = Effect.catchTags({
        SignInFailed: ({ cause }: SignIn.Failed) =>
          Effect.logWarning(`sign-in at ${host} failed`, cause).pipe(
            Effect.as(
              HttpServerResponse.text(`${host} didn't complete the sign-in. ${again}`, {
                status: 502,
              }),
            ),
          ),
      });

      const start = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const browser = randomBytes(32).toString("base64url");
        const authorize = yield* accounts.start(browser);

        if (authorize === undefined)
          return HttpServerResponse.text(
            "Too many people sign in right now. Try again in a moment.",
            {
              status: 503,
            },
          );

        const started: Started = {
          browser,
          next: nextOf(prefix, urlOf(request).searchParams.get("next")),
          expires: Date.now() + SignIn.minutes * 60_000,
        };

        return HttpServerResponse.redirect(authorize.href).pipe(
          HttpServerResponse.setCookieUnsafe(stateCookie, sign(key, started), {
            ...cookie,
            path: `${prefix}/auth`,
            maxAge: `${SignIn.minutes} minutes`,
          }),
        );
      }).pipe(failed);

      const callback = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const started = verify<Started>(key, request.cookies[stateCookie], Date.now());

        const user =
          started === undefined
            ? undefined
            : yield* accounts.finish(urlOf(request).searchParams, started.browser);

        if (started === undefined || user === undefined)
          return HttpServerResponse.text(`This sign-in expired or was already used. ${again}`, {
            status: 400,
          });

        if (!users.includes(user))
          return HttpServerResponse.text(
            `${host} signed you in as ${user}, who may not open Calder.`,
            { status: 403 },
          ).pipe(clear(stateCookie, `${prefix}/auth`));

        const session: Session = {
          user,
          expires: Date.now() + sessionDays * 24 * 60 * 60_000,
        };

        return HttpServerResponse.redirect(started.next).pipe(
          HttpServerResponse.setCookieUnsafe(sessionCookie, sign(key, session), {
            ...cookie,
            path: prefix,
            maxAge: `${sessionDays} days`,
          }),
          clear(stateCookie, `${prefix}/auth`),
        );
      }).pipe(failed);

      return Layer.mergeAll(
        gate({ origin: app.origin, prefix, key, users }),
        HttpRouter.add(
          "GET",
          `${prefix}/auth/client-metadata.json`,
          HttpServerResponse.jsonUnsafe(accounts.metadata),
        ),
        HttpRouter.add("GET", `${prefix}/auth/sign-in`, start),
        HttpRouter.add("GET", `${prefix}/auth/callback`, callback),
        HttpRouter.add(
          "GET",
          `${prefix}/auth/sign-out`,
          // The browser may hold the page from a controller that let it (Http.ts `pages`), and would show that.
          HttpServerResponse.redirect("/").pipe(
            clear(sessionCookie, prefix),
            HttpServerResponse.setHeader("clear-site-data", '"cache"'),
          ),
        ),
      );
    }),
  );

/**
 * The UI for people beyond the Tailnet, on its own listener for a proxy to expose: at the path of
 * `publicUrl` (`/app`), to the accounts in `web.users` once they signed in at `web.pds`. The listener
 * serves nothing else, so agents, workers, the CLI, Gitea's webhook and outputs stay on the private
 * one (`url`).
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config;
    const web = config.web;

    if (web === null) return Layer.empty;

    const app = new URL(config.publicUrl);
    const prefix = app.pathname.replace(/\/$/, "");

    if (!isPath(prefix))
      return yield* Effect.die(
        new Error(`publicUrl ${config.publicUrl} needs a path, such as /app, for the web UI`),
      );

    const rpc = uiRpc(`${prefix}/rpc`, Operator.signedIn).pipe(Layer.provide(Ui.handlers));

    const routes = Layer.mergeAll(
      signIn({ app, prefix, key: sessionKey(config.stateDir), pds: web.pds, users: web.users }),
      outputs(prefix, config.url),
      rpc,
      config.ui === null ? Layer.empty : pages(config.ui, prefix),
    );

    return serve(
      routes,
      BunHttpServer.layer({ port: web.listen.port, hostname: web.listen.host, idleTimeout: 0 }),
    );
  }),
);
