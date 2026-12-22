// Run by tangled-spindle.test.ts under Bun, whose server the spindle's listener uses and vitest's Node lacks:
// asks for logs over WebSockets as Tangled's web app does, and prints what came.
import { decodeAll } from "@atproto/lex-cbor";
import { BunHttpServer } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { serve } from "#/controller/Http.ts";
import * as knots from "./knot.ts";
import { hidden, spindle, unknown } from "./spindle.ts";
import { insertRun, insertStep, layer as database } from "./sqlite.ts";

export interface Answer {
  /** What the socket closed with, and the subprotocol the server chose. */
  readonly code?: number;
  readonly protocol?: string;
  readonly frames: ReadonlyArray<{
    readonly header: { readonly op: number; readonly t: string };
    readonly body: Readonly<Record<string, string | number>>;
  }>;
  /** Of a request that got no socket. */
  readonly status?: number;
  readonly error?: string;
}

const method = "org.tangled.ci.subscribePipelineLogs";
const { satori, hauke, main } = knots;

const port = await (async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = probe;
  await probe.stop(true);

  return port!;
})();

const urlOf = (repo: string, pipeline: string, workflows: ReadonlyArray<string>) => {
  const search = new URLSearchParams({ repo, pipeline });

  for (const workflow of workflows) search.append("workflows", workflow);

  return `http://127.0.0.1:${port}/xrpc/${method}?${search}`;
};

const listen = (url: string, token?: string) =>
  new Promise<Answer>((resolve) => {
    const frames: Array<Answer["frames"][number]> = [];

    const socket = new WebSocket(
      url.replace(/^http/, "ws"),
      token === undefined ? [] : ["tangled.token", token],
    );

    socket.binaryType = "arraybuffer";

    socket.addEventListener("message", ({ data }: MessageEvent<ArrayBuffer>) => {
      const [header, body] = decodeAll(new Uint8Array(data)) as unknown as [
        Answer["frames"][number]["header"],
        Answer["frames"][number]["body"],
      ];

      frames.push({ header, body });
    });

    socket.addEventListener("close", ({ code }) =>
      resolve({ code, protocol: socket.protocol, frames }),
    );
  });

/** The answer to an upgrade that is refused, which a WebSocket keeps to itself. */
const refused = async (url: string, headers: Record<string, string> = { upgrade: "websocket" }) => {
  const response = await fetch(url, { headers: { ...headers, connection: "upgrade" } });
  const { error } = (await response.json()) as { error: string };

  return { status: response.status, error, frames: [] };
};

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { routes } = yield* spindle(knots.withBot);
  yield* insertRun("satori-1", { at: 100, sha: main, status: "failed" });
  yield* insertStep("satori-1", "test / 1", { status: "failed", started: 110, finished: 120 });
  yield* insertRun("satori-2", { at: 200, sha: main, status: "running" });
  yield* sql`update runs set finished_at = null where id = 'satori-2'`;
  yield* insertRun("hidden-1", { at: 100, sha: main });

  yield* Layer.build(
    serve(routes, BunHttpServer.layer({ port, hostname: "127.0.0.1", idleTimeout: 0 })),
  );

  return yield* Effect.promise(async (): Promise<Record<string, Answer>> => ({
    step: await listen(urlOf(satori, "satori-1", ["test / 1"])),
    running: await listen(urlOf(satori, "satori-2", ["calder"])),
    all: await listen(urlOf(satori, "satori-1", [])),
    member: await listen(
      urlOf(hidden, "hidden-1", ["calder"]),
      await knots.memberToken({ repo: hidden, method, by: hauke }),
    ),
    stranger: await refused(urlOf(hidden, "hidden-1", ["calder"])),
    unknown: await refused(urlOf(unknown, "hidden-1", ["calder"])),
    noRun: await refused(urlOf(satori, "satori-9", ["calder"])),
    otherRun: await refused(urlOf(satori, "hidden-1", ["calder"])),
    noStep: await refused(urlOf(satori, "satori-1", ["calder", "nothing"])),
    plain: await refused(urlOf(satori, "satori-1", ["calder"]), {}),
  }));
});

console.log(
  JSON.stringify(await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(database)))),
);
