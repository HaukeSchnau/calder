import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcTest from "effect/rpc/RpcTest";
import { vi } from "vite-plus/test";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import * as Fleet from "#/controller/Fleet.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { type ActiveJob, Jobs } from "#/controller/Jobs.ts";
import * as Leases from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Projects } from "#/controller/Projects.ts";
import { handlers, Reported } from "#/controller/WorkerServer.ts";
import { type EvaluatedBuilds, type Job, type Pool, WorkerRpcs } from "#/Protocol.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { noEstimates, noHosts, noMirror } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const derivation = (name: string) => ({
  drv: `/nix/store/${"0".repeat(32)}-${name}.drv`,
  out: `/nix/store/${"0".repeat(32)}-${name}`,
  system: "x86_64-linux",
});

/** Calls `evaluated` as the worker of a job of `spec`, and returns what the controller's runs took. */
const call = (spec: Partial<Extract<Job, { _tag: "Step" }>>, builds: EvaluatedBuilds) =>
  Effect.gen(function* () {
    const taken: Array<{ runId: string; builds: EvaluatedBuilds; pool: Pool }> = [];

    const job = {
      id: "job-1",
      pool: "pr",
      spec: { _tag: "Step", run: { id: "app-2" }, step: "a", ...spec },
    } as unknown as ActiveJob;

    const services = Layer.mergeAll(
      config(),
      Layer.succeed(Jobs)({ authorize: () => Effect.succeed(job) } as unknown as Jobs["Service"]),
      Layer.succeed(Leases.Leases)({} as unknown as Leases.Leases["Service"]),
      Layer.succeed(Fleet.Fleet)({} as unknown as Fleet.Fleet["Service"]),
      Layer.succeed(Live)({} as unknown as Live["Service"]),
      forge.gitea({} as unknown as Gitea["Service"]),
      Layer.succeed(Projects)({} as unknown as Projects["Service"]),
      Layer.succeed(Cache)({} as unknown as Cache["Service"]),
      Layer.succeed(Comments)({} as unknown as Comments["Service"]),
      noHosts,
      noMirror,
      noEstimates,
      Layer.succeed(Reported)({
        reported: (runId, reported, pool) =>
          Effect.sync(() => {
            taken.push({ runId, builds: reported, pool });

            return Object.values(reported.derivations).map((d) => d.drv);
          }),
      }),
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
        {} as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"],
      ),
    );

    const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
      Effect.provide(handlers.pipe(Layer.provide(services))),
    );

    const exit = yield* Effect.exit(client.evaluated({ job: "job-1", token: "t", ...builds }));

    return { exit, taken };
  }).pipe(Effect.scoped, Effect.provide(sqlite));

describe("a worker's report of builds its evaluation got", () => {
  it.effect("reaches the run's builds of the job's own evaluation, in the job's pool", () =>
    Effect.gen(function* () {
      const { exit, taken } = yield* call(
        {
          evaluate: {
            builds: [
              { name: "a", attr: "checks.x86_64-linux.a" },
              { name: "b", attr: "checks.x86_64-linux.b" },
            ],
            planned: [],
          },
        },
        // A worker names only its own builds: a build of another run's, or a step of this one it doesn't
        // evaluate, goes nowhere.
        {
          derivations: { a: derivation("a"), deploy: derivation("deploy") },
          uses: { a: ["b"], deploy: ["a"] },
        },
      );

      // It answers with what the run's controller holds roots of, which the worker then pushes no more.
      expect(exit).toEqual(Exit.succeed([derivation("a").drv]));
      expect(taken).toEqual([
        {
          runId: "app-2",
          builds: { derivations: { a: derivation("a") }, uses: { a: ["b"] } },
          pool: "pr",
        },
      ]);
    }),
  );

  it.effect("takes nothing from a job that evaluates no builds, nor from an audit's", () =>
    Effect.gen(function* () {
      const builds = { derivations: { a: derivation("a") }, uses: {} };
      const build = yield* call({ derivation: derivation("a").drv }, builds);

      const audit = yield* call(
        {
          evaluate: {
            builds: [],
            planned: [],
            audit: { footprints: [], evaluations: [] },
          },
        },
        builds,
      );

      for (const { exit, taken } of [build, audit]) {
        expect(exit).toEqual(Exit.succeed([]));
        expect(taken.flatMap((t) => Object.keys(t.builds.derivations))).toEqual([]);
      }
    }),
  );
});
