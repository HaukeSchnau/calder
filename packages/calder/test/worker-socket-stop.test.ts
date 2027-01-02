import { BunSocketServer } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { named, report } from "#/controller/Stopping.ts";
import { protocol } from "#/controller/WorkerServer.ts";
import { type JobResult, Unauthorized, WorkerRpcs } from "#/Protocol.ts";
import { type Client, fetchJob, layerClient } from "#/worker/Client.ts";

class Rpcs extends RpcGroup.make(Rpc.make("job", { success: Schema.String })) {}

/** The worker socket at `path`, whose jobs are `answer`. */
const serve = (path: string, answer: string) =>
  named("RPC server", RpcServer.layer(Rpcs)).pipe(
    Layer.provide(Rpcs.toLayer({ job: () => Effect.succeed(answer) })),
    Layer.provide(protocol),
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(named("socket", BunSocketServer.layer({ path }))),
  );

const socketPath = () => join(mkdtempSync(join(tmpdir(), "calder-worker-socket-")), "worker.sock");

describe("the worker socket", () => {
  // 2 Jan 2027: a plan's job carries its project's footprint records. Once infra's were over 16 MiB, no plan of its
  // pull requests could read its job, and each tried for 15 minutes.
  it.live(
    "hands a worker a job of more than 16 MiB",
    () =>
      Effect.gen(function* () {
        const path = socketPath();
        const size = 17 * 1024 ** 2;
        yield* Layer.build(serve(path, "x".repeat(size)));

        const job = yield* Effect.gen(function* () {
          return yield* (yield* RpcClient.make(Rpcs)).job();
        }).pipe(Effect.provide(layerClient(path)), Effect.timeout("20 seconds"));

        expect(job).toHaveLength(size);
      }).pipe(Effect.scoped),
    30_000,
  );

  it.live("has a worker that can't read its job end it at once, with the reason", () =>
    Effect.gen(function* () {
      const path = socketPath();

      const run = {
        id: "app-1",
        project: "app",
        number: 1,
        revision: "x".repeat(10_000),
        branch: null,
        trust: "pr",
        event: { _tag: "Push", branch: "main" },
        flake: "",
        mirror: "",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      };

      const job = { _tag: "Plan", run, earlier: null };
      let asked = 0;
      let result: JobResult | undefined;

      const handlers = WorkerRpcs.toLayer(
        Effect.succeed({
          job: () => Effect.sync(() => (asked++, job)),
          // The controller forgets a job once it ended, as Jobs does.
          finish: (ended: { readonly result: JobResult }) =>
            Effect.suspend(() => {
              if (result !== undefined)
                return Effect.fail(Unauthorized.make({ reason: "unknown job or wrong token" }));
              result = ended.result;

              return Effect.void;
            }),
        } as never),
      );

      yield* Layer.build(
        RpcServer.layer(WorkerRpcs).pipe(
          Layer.provide(handlers),
          Layer.provide(protocol),
          Layer.provide(RpcSerialization.layerNdjson),
          Layer.provide(BunSocketServer.layer({ path })),
        ),
      );

      const fetched = yield* Effect.gen(function* () {
        const client: Client = yield* RpcClient.make(WorkerRpcs);

        return yield* fetchJob(client, { job: "j", token: "t" });
      }).pipe(
        Effect.provide(layerClient(path, { maxBufferSize: 5_000 })),
        Effect.timeout("3 seconds"),
      );

      expect([fetched, asked]).toEqual([null, 1]);
      expect(result).toMatchObject({
        _tag: "Died",
        message: expect.stringMatching(
          /^the worker can't read its job: .*exceeded the maximum size of 5000$/,
        ),
      });
    }).pipe(Effect.scoped),
  );

  it.live("stops its RPC server while a worker leaves an answer untaken", () =>
    Effect.gen(function* () {
      const path = socketPath();
      const server = serve(path, "x".repeat(1_000_000));
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(server, scope);

      // A worker that asks and doesn't read: the answer doesn't fit the socket's buffers.
      const worker = connect(path, () =>
        worker.write(
          `${JSON.stringify({ _tag: "Request", id: "1", tag: "job", payload: null, headers: [] })}\n`,
        ),
      );

      worker.pause();
      yield* Effect.sleep("500 millis");

      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
        startImmediately: true,
      });

      yield* Effect.sleep("1 second");
      // Closing the socket server waits for the worker's connection; the RPC server no longer waits for the answer.
      expect(report(Date.now()).map((line) => line.split(" for ")[0])).toEqual(["socket"]);
      worker.destroy();
      yield* Fiber.join(stopping);
    }),
  );
});
