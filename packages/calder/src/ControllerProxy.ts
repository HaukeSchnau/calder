import type { ServerWebSocket } from "bun";
import * as Effect from "effect/Effect";
import { existsSync, rmSync } from "node:fs";
import type { Published } from "./Publish.ts";

/**
 * The controller's routes a worker on an agent uses: its RPC, the mirrors, the store and outputs, each
 * behind the job's token, and its health, which tells a failed transfer whether the controller is away. The
 * UI's RPC (`/rpc`), which needs no sign-in on the Tailnet and can start trusted runs, and the agents' own
 * (`/agent`) stay out of a sandboxed worker's reach.
 */
export const forwarded = (pathname: string) =>
  pathname === "/worker" ||
  pathname === "/health" ||
  pathname === "/store" ||
  pathname === "/outputs" ||
  pathname.startsWith("/git/");

/**
 * `headers` without what belongs to one connection (RFC 9110 7.6.1): the fixed hop-by-hop set and the
 * headers its `Connection` names. Requests and responses cross two connections here.
 */
export const withoutHopByHop = (headers: Headers) => {
  const kept = new Headers(headers);

  const named = (headers.get("connection") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");

  for (const name of [
    ...named,
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]) {
    kept.delete(name);
  }

  return kept;
};

interface Peer {
  readonly target: string;
  upstream: WebSocket | null;
  /** What the worker sent before the controller's side was open, and its size in bytes. */
  readonly early: Array<string | Buffer>;
  earlyBytes: number;
}

/**
 * How much a worker may send before the controller's side is open. The queue is the agent's memory, outside
 * the worker unit's limit; a worker's RPC sends one batch of events at a time.
 */
const earlyLimit = 64 * 1024 ** 2;

/**
 * How an evaluation's worker asks its agent to push derivations to the controller's store (`serve`'s
 * `push`): the answer says whether they got there, and why not.
 */
export interface Pushed {
  readonly ok: boolean;
  readonly message: string;
}

/** The most derivations one request may name, and its most bytes: fleet's evaluations push about 80. */
const pushLimit = 10_000;
const pushBytes = 2 * 1024 ** 2;

const unixIdleTimeout = { idleTimeout: 0 };

/**
 * Serves the controller to one job's worker on a unix socket, which the worker's unit can reach from its
 * own network namespace (`Main.bridge`): requests to `forwarded` routes go on to `controller`, the agent's
 * URL of it, and WebSockets to `/worker` are relayed both ways. With `push`, for an evaluation's worker,
 * `POST /push` with `{ "drvs": [...] }` has the agent push those derivations to the controller's store and
 * answers with `Pushed`, so the store's key never enters the worker's sandbox: one push at a time, which
 * `push` ends once its `signal` aborts, when the scope closes, which waits for it. `push` holds roots of
 * the derivations until its copy ended (Agent `push`), which `GET /push` tells the worker. With `publish`,
 * for a build's worker, `POST /publish` has the agent publish the outputs of the derivation the job builds
 * to the binary cache and answers with `Published`, one publish at a time, which also ends with the scope.
 * Closes with the scope.
 */
export const serve = (
  path: string,
  controller: string,
  routes: {
    readonly push?: ((drvs: ReadonlyArray<string>, signal: AbortSignal) => Promise<Pushed>) | null;
    readonly publish?: ((signal: AbortSignal) => Promise<Published>) | null;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (existsSync(path)) rmSync(path);
      const base = controller.replace(/\/$/, "");
      // The job's push, which runs as the agent and outside the job's limits, ends with the job, which
      // waits for it: its roots are in the job's directory.
      const ended = new AbortController();
      let pushing: Promise<unknown> | null = null;

      // The publish that runs, which the scope waits for once it aborted it: its command still holds the
      // agent's build slot until it exited.
      let publishing: Promise<unknown> | null = null;
      const push = routes.push ?? null;
      const publish = routes.publish ?? null;

      const server = Bun.serve<Peer>({
        unix: path,
        // Outputs such as packaged desktop apps, far past Bun's 128 MiB default (controller/Http.ts).
        maxRequestBodySize: 8 * 1024 ** 3,
        // Bun ends a connection idle for 10 s, a forwarded request waiting for the controller's answer
        // included, and a push or publish may wait minutes. On a unix socket Bun ignores
        // `server.timeout(request, 0)` (1.4.4), and its types forbid the `idleTimeout` it honors there.
        ...(unixIdleTimeout as object),
        fetch(request, server) {
          const url = new URL(request.url);

          if (url.pathname === "/push" && push !== null && request.method === "POST") {
            const refuse = (status: number, message: string) =>
              Response.json({ ok: false, message } satisfies Pushed, { status });

            // Bun reads a body whole before `json` parses it, up to `maxRequestBodySize`.
            if (Number(request.headers.get("content-length") ?? Number.NaN) > pushBytes)
              return refuse(413, `a push names at most ${pushBytes} bytes of derivations`);

            if (request.headers.get("content-length") === null)
              return refuse(411, "a push says its length");

            if (pushing !== null) return refuse(409, "a push of this job's runs already");
            // It answers once the derivations are in the store, minutes later for a large closure.

            const answered = request
              .json()
              .then((body: unknown) => {
                const drvs =
                  typeof body === "object" && body !== null && "drvs" in body ? body.drvs : null;

                return Array.isArray(drvs) &&
                  drvs.length <= pushLimit &&
                  drvs.every((d) => typeof d === "string")
                  ? push(drvs as ReadonlyArray<string>, ended.signal).then((pushed) =>
                      Response.json(pushed, { status: pushed.ok ? 200 : 502 }),
                    )
                  : refuse(400, `expected { "drvs": [...] } of at most ${pushLimit}`);
              })
              .catch((error: unknown) => refuse(400, String(error)));

            pushing = answered;

            return answered.finally(() => (pushing = null));
          }

          // An older agent's push holds no roots, and a worker pushes nothing to it (Steps.ts `evaluate`).
          if (url.pathname === "/push" && push !== null && request.method === "GET")
            return Response.json({
              ok: true,
              message: "a push holds roots of what it copies until its copy ended",
            } satisfies Pushed);

          if (url.pathname === "/publish" && publish !== null && request.method === "POST") {
            if (publishing !== null)
              return Response.json(
                { ok: false, message: "a publish of this job's runs already" } satisfies Published,
                { status: 409 },
              );
            // It answers once the cache serves the outputs, minutes later for a large closure.
            const published = publish(ended.signal);
            publishing = published.then(
              () => (publishing = null),
              () => (publishing = null),
            );

            return published.then((p) => Response.json(p, { status: p.ok ? 200 : 502 }));
          }

          if (!forwarded(url.pathname))
            return new Response("not a worker's route\n", { status: 404 });
          const target = `${base}${url.pathname}${url.search}`;

          if (url.pathname === "/worker") {
            const data: Peer = {
              target: target.replace(/^http/, "ws"),
              upstream: null,
              early: [],
              earlyBytes: 0,
            };

            return server.upgrade(request, { data })
              ? undefined
              : new Response("WebSocket only\n", { status: 426 });
          }

          const headers = withoutHopByHop(request.headers);
          headers.delete("host");
          const body = request.method === "GET" || request.method === "HEAD" ? null : request.body;

          return fetch(target, {
            method: request.method,
            headers,
            body,
            redirect: "manual",
            decompress: false,
            // Bun aborts a fetch idle for 5 to 6 minutes (its 300 s default, swept once a minute), and the controller may answer later.
            timeout: false,
          })
            .then(
              (response) =>
                new Response(response.body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: withoutHopByHop(response.headers),
                }),
            )
            .catch(() => new Response("the controller can't be reached\n", { status: 502 }));
        },
        websocket: {
          open(ws: ServerWebSocket<Peer>) {
            const upstream = new WebSocket(ws.data.target);
            upstream.binaryType = "arraybuffer";
            ws.data.upstream = upstream;
            upstream.addEventListener("open", () => {
              for (const message of ws.data.early.splice(0)) upstream.send(message);
            });

            upstream.addEventListener("message", (event) =>
              ws.send(
                typeof event.data === "string"
                  ? event.data
                  : new Uint8Array(event.data as ArrayBuffer),
              ),
            );
            upstream.addEventListener("close", (event) =>
              ws.close(
                event.code === 1005 || event.code === 1006 ? 1011 : event.code,
                event.reason,
              ),
            );
            upstream.addEventListener("error", () =>
              ws.close(1011, "the controller can't be reached"),
            );
          },
          message(ws: ServerWebSocket<Peer>, message) {
            const upstream = ws.data.upstream;

            if (upstream !== null && upstream.readyState === WebSocket.OPEN) {
              upstream.send(message);

              return;
            }

            ws.data.earlyBytes +=
              typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;

            if (ws.data.earlyBytes > earlyLimit)
              return ws.close(1009, "too much before the controller answered");
            ws.data.early.push(message);
          },
          close(ws: ServerWebSocket<Peer>) {
            ws.data.upstream?.close();
          },
        },
      });

      return { server, ended, publishing: () => publishing, pushing: () => pushing };
    }),
    ({ server, ended, publishing, pushing }) =>
      Effect.sync(() => ended.abort()).pipe(
        Effect.andThen(Effect.promise(() => server.stop(true))),
        Effect.andThen(Effect.promise(() => Promise.all([publishing(), pushing()]))),
      ),
  );
