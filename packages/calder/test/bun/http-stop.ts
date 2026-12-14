// Run by http-stop.test.ts under Bun, whose server the controller's HTTP layer uses and vitest's Node lacks:
// stops a server of the controller's (Http.ts `serve`) once with an agent's WebSocket open and once with a
// download in flight, and prints how each stop went.
import { BunHttpServer } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { serve } from "#/controller/Http.ts";

class Rpcs extends RpcGroup.make(Rpc.make("ping", { success: Schema.String })) {}

/** Agents' connections, as `/agent` serves them. */
const agents = RpcServer.layer(Rpcs).pipe(
  Layer.provide(Rpcs.toLayer({ ping: () => Effect.succeed("pong") })),
  Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/agent" })),
  Layer.provide(RpcSerialization.layerJson),
);

const encoded = (text: string) => new TextEncoder().encode(text);

/** A download such as `/store`'s, whose second half comes a second later. */
const download = HttpRouter.add(
  "GET",
  "/download",
  HttpServerResponse.stream(
    Stream.concat(
      Stream.succeed(encoded("first ")),
      Stream.fromEffect(Effect.as(Effect.sleep("1 second"), encoded("second"))),
    ),
  ),
);

const health = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"));

const started = Effect.gen(function* () {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  yield* Effect.promise(() => probe.stop(true));
  const scope = yield* Scope.make();

  yield* Layer.buildWithScope(
    serve(
      Layer.mergeAll(agents, download, health),
      // As the controller's: an idle connection stays open until the client closes it.
      BunHttpServer.layer({ port, hostname: "127.0.0.1", idleTimeout: 0 }),
    ),
    scope,
  );

  return { url: `http://127.0.0.1:${port}`, scope };
});

/** Starts stopping the server; the result waits for the stop and gives how long it took in ms. */
const stop = (scope: Scope.Closeable) =>
  Effect.gen(function* () {
    const since = Date.now();

    const fiber = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
      startImmediately: true,
    });

    return Effect.map(Fiber.await(fiber), () => Date.now() - since);
  });

const withSocket = Effect.gen(function* () {
  const { url, scope } = yield* started;
  // An agent also leaves a connection idle between its requests.
  yield* Effect.promise(() => fetch(`${url}/health`).then((r) => r.text()));
  const socket = new WebSocket(`${url.replace(/^http/, "ws")}/agent`);

  yield* Effect.callback<void>((resume) =>
    socket.addEventListener("open", () => resume(Effect.void)),
  );

  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", (event) => resolve(event.code)),
  );

  const ms = yield* yield* stop(scope);

  return { ms, code: yield* Effect.promise(() => closed) };
});

const withDownload = Effect.gen(function* () {
  const { url, scope } = yield* started;
  const response = yield* Effect.promise(() => fetch(`${url}/download`));
  const stopped = yield* stop(scope);
  const body = yield* Effect.promise(() => response.text());

  return { ms: yield* stopped, body };
});

const result = await Effect.runPromise(
  Effect.all({ socket: withSocket, download: withDownload }).pipe(Effect.scoped),
);

console.log(JSON.stringify(result));
