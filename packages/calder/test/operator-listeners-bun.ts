// Run by operator.test.ts under Bun, whose server the controller's listeners use and vitest's Node lacks: makes
// each operator call of the private listener (Http.ts) and of the web app (Web.ts), and prints what became of it.
import { BunHttpServer } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, uiRpc } from "#/controller/Http.ts";
import * as Operator from "#/controller/Operator.ts";
import { sign, signIn } from "#/controller/Web.ts";
import * as Remote from "#/Remote.ts";
import { config } from "./config.ts";
import { calls, handlers, use } from "./operator-calls.ts";

const dir = mkdtempSync(join(tmpdir(), "calder-operator-"));
const right = join(dir, "right");
const wrong = join(dir, "wrong");

writeFileSync(right, "s3cret");

writeFileSync(wrong, "another");

const user = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const key = Buffer.alloc(32, 7);
const lines: Array<string> = [];

const freePort = Effect.promise(async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);

  return port;
});

const listen = (port: number) =>
  BunHttpServer.layer({ port, hostname: "127.0.0.1", idleTimeout: 0 });

const reached = new Set<string>();
const answers = handlers((call) => void reached.add(call));

/** Whether the call ran in the controller, or what it said. */
const outcome = (client: Parameters<typeof use>[0], call: (typeof calls)[number]) =>
  Effect.gen(function* () {
    reached.clear();

    const refused = yield* use(client, call).pipe(
      Effect.as(false),
      Effect.orElseSucceed(() => true),
    );

    return refused ? "refused" : reached.has(call) ? "ran" : "lost";
  });

/** What `ask` gives for each call. */
const each = <A, E, R>(ask: (call: (typeof calls)[number]) => Effect.Effect<A, E, R>) =>
  Effect.forEach(calls, (call) => Effect.map(ask(call), (a) => [call, a] as const)).pipe(
    Effect.map((entries) => Object.fromEntries(entries)),
  );

const cli = (url: string, file: string, call: (typeof calls)[number]) =>
  Effect.gen(function* () {
    process.env.CALDER_OPERATOR_TOKEN_FILE = file;

    return yield* outcome(yield* Remote.client, call);
  }).pipe(Effect.scoped, Effect.provide(Remote.layer(url)));

/** A client that sends `headers` as it connects, as a proxy or a browser does. */
const connected = (url: string, headers: Record<string, string>) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(url).pipe(
        Layer.provide(
          Layer.succeed(Socket.WebSocketConstructor)(
            (url) => new WebSocket(url, { headers } as never) as never,
          ),
        ),
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const [inside, outside] = [yield* freePort, yield* freePort];
    const app = `http://127.0.0.1:${outside}`;

    yield* Layer.build(
      serve(
        uiRpc("/rpc", Operator.byToken).pipe(
          Layer.provide(answers),
          Layer.provide(
            config({ operator: { tokenFile: "", calls: "refuse" }, operatorToken: "s3cret" }),
          ),
        ),
        listen(inside),
      ),
    );

    yield* Layer.build(
      serve(
        Layer.mergeAll(
          signIn({
            app: new URL(`${app}/app`),
            prefix: "/app",
            key,
            pds: "https://pds.test",
            users: [user],
          }),
          uiRpc("/app/rpc", Operator.signedIn).pipe(Layer.provide(answers)),
        ).pipe(Layer.provide(FetchHttpClient.layer)),
        listen(outside),
      ),
    );

    const url = `http://127.0.0.1:${inside}`;
    const ws = `ws://127.0.0.1:${inside}/rpc`;

    const privately = yield* each((call) =>
      Effect.all({
        with: cli(url, right, call),
        without: cli(url, join(dir, "absent"), call),
        wrong: cli(url, wrong, call),
      }),
    );

    const cookie = `calder_session=${sign(key, { user, expires: Date.now() + 60_000 })}`;

    const session = yield* each((call) =>
      Effect.flatMap(Remote.client, (client) => outcome(client, call)).pipe(
        Effect.scoped,
        Effect.provide(connected(`ws://127.0.0.1:${outside}/app/rpc`, { cookie, origin: app })),
      ),
    );

    /** The answer's status to a WebSocket that opens at `path` of the app. */
    const status = (path: string, headers: Record<string, string>) =>
      Effect.promise(async () => {
        const upgrade = {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
        };

        return (await fetch(`${app}${path}`, { headers: { ...headers, ...upgrade } })).status;
      });

    const withoutSession = yield* status("/app/rpc", { origin: app });

    // In the spellings the router takes.
    const elsewhere = yield* Effect.forEach(
      ["/app/rpc", "/app/RPC", "/app/rpc/", "/app//rpc", "/app/%72pc", "/APP/rpc"],
      (path) => status(path, { origin: "http://127.0.0.1", cookie }),
    );

    const from = yield* Effect.forEach([{}, { "x-forwarded-for": "100.64.0.7" }], (headers) =>
      Effect.gen(function* () {
        lines.length = 0;

        yield* outcome(yield* Remote.client, "merge").pipe(
          RpcClient.withHeaders({ "x-forwarded-for": "6.6.6.6", "calder-caller": "6.6.6.6" }),
        );

        return / from (.*), build /.exec(lines[0] ?? "")?.[1];
      }).pipe(Effect.scoped, Effect.provide(connected(ws, headers))),
    );

    return { private: privately, session, withoutSession, elsewhere, from };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Logger.layer([Logger.make<unknown, void>((e) => void lines.push(String(e.message)))]),
    ),
  ),
);

rmSync(dir, { recursive: true });

console.log(JSON.stringify(result));

process.exit(0);
