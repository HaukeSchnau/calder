import { BunHttpServer } from "@effect/platform-bun";
import { type Operator as OperatorTag, UiRpcs } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpStaticServer from "effect/http/HttpStaticServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { AgentRpcs } from "#/Protocol.ts";
import { Config } from "./Config.ts";
import * as Idle from "./Idle.ts";
import * as Operator from "./Operator.ts";
import * as Outputs from "./Outputs.ts";
import * as Remote from "./Remote.ts";
import * as Ui from "./Ui.ts";
import * as Webhook from "./gitea/Webhook.ts";
import * as WorkerServer from "./WorkerServer.ts";

/**
 * Gitea's webhook, the UI's RPC over a WebSocket, the UI itself, and what agents and their workers on
 * other hosts call.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config;

    const rpc = uiRpc("/rpc", Operator.byToken).pipe(Layer.provide(Ui.handlers));

    const agents = RpcServer.layer(AgentRpcs).pipe(
      Layer.provide(Remote.agentHandlers),
      Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/agent" })),
      Layer.provide(RpcSerialization.layerJson),
    );

    const workers = WorkerServer.server.pipe(
      Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/worker" })),
      Layer.provide(RpcSerialization.layerJson),
    );

    const routes = Layer.mergeAll(
      config.gitea === null ? Layer.empty : HttpRouter.add("POST", "/hooks/gitea", Webhook.handle),
      HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
      HttpRouter.add("GET", "/idle", Idle.handle),
      HttpRouter.add("GET", "/git/*", Remote.git),
      HttpRouter.add("POST", "/git/*", Remote.git),
      HttpRouter.add("PUT", "/outputs", Remote.output),
      HttpRouter.add("GET", "/store", Remote.store),
      Outputs.route,
      rpc,
      agents,
      workers,
      config.ui === null ? Layer.empty : pages(config.ui, "/"),
    );

    return serve(
      routes,
      // Agents upload task outputs such as packaged desktop apps, far past Bun's 128 MiB default. Bun also
      // closes a response that stalls for 10 s, which cut git fetches and downloads to agents on slow links
      // and quiet log follows; the proxy in front keeps its own timeouts.
      BunHttpServer.layer({
        port: config.listen.port,
        hostname: config.listen.host,
        maxRequestBodySize: 8 * 1024 ** 3,
        idleTimeout: 0,
      }),
    );
  }),
);

/** The UI's RPC over a WebSocket at `path`, whose operator calls `operator` judges. */
export const uiRpc = <E, R>(path: `/${string}`, operator: Layer.Layer<OperatorTag, E, R>) =>
  RpcServer.layer(UiRpcs).pipe(
    Layer.provide(operator),
    Layer.provide(RpcServer.layerProtocolWebsocket({ path }).pipe(Layer.provide(Operator.caller))),
    Layer.provide(RpcSerialization.layerJson),
  );

/**
 * The UI, built in `root`, under `prefix`. Browsers keep what is in `assets/`, whose names carry their content's
 * hash, and never the page. Store files are all from 1970, and from that Last-Modified browsers would show the
 * page for years without asking, also to someone who signed out. Asking wouldn't do either: every build's page has
 * the same size, and so the same ETag.
 */
export const pages = (root: string, prefix: `/${string}`) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;

      const file = (yield* HttpStaticServer.make({ root, spa: true })).pipe(
        Effect.catch(HttpServerRespondable.toResponse),
      );

      yield* router.prefixed(prefix).add("GET", "/*", (request) =>
        request.url.startsWith("/assets/")
          ? file
          : file.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                request.modify({
                  headers: Headers.removeMany(request.headers, [
                    "if-none-match",
                    "if-modified-since",
                  ]),
                }),
              ),
              Effect.map(HttpServerResponse.setHeader("cache-control", "no-store")),
            ),
      );
    }),
  );

/**
 * Serves `routes` on `server`. A stop closes the WebSockets first, which never end on their own and held
 * each stop for the server's 20 s grace: agents, workers and the UI reconnect, to the next controller once
 * it listens. Requests in flight, such as downloads and uploads, still get the grace to finish.
 */
export const serve = <E, R, A, E2, R2>(
  routes: Layer.Layer<never, E, R>,
  server: Layer.Layer<A, E2, R2>,
) => {
  // The fibers that serve the WebSockets open now.
  const sockets = new Set<Fiber.Fiber<unknown, unknown>>();

  // Built after the server, so its finalizer runs before the server's stop.
  const closeSockets = Layer.effectDiscard(
    Effect.addFinalizer(() => Fiber.interruptAll([...sockets])),
  );

  const served = HttpRouter.serve(routes, {
    disableLogger: true,
    middleware: (app) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        if (request.headers["upgrade"]?.toLowerCase() !== "websocket") return yield* app;
        const fiber = yield* Effect.fiber;
        sockets.add(fiber);

        return yield* Effect.ensuring(
          app,
          Effect.sync(() => sockets.delete(fiber)),
        );
      }),
  });

  return closeSockets.pipe(Layer.provide(served), Layer.provide(server));
};
