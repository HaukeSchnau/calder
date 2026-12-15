import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { Agents, type AgentUsage } from "#/controller/Agents.ts";
import { away, busy } from "#/controller/Idle.ts";
import { Jobs, layer as jobs } from "#/controller/Jobs.ts";
import type { Job } from "#/Protocol.ts";
import { config } from "./config.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

// On a Calder host the test's user may not hand files to the pools' groups, which the controller does.
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof NodeFs>()),
  chownSync: () => {},
}));

/** systemd as the controller sees it: every worker's unit starts and keeps running. */
const systemd = ChildProcessSpawner.make((command) => {
  const args = ChildProcess.isStandardCommand(command) ? command.args : [];
  const stdout = args.includes("ActiveState") ? "ActiveState=active\nResult=success\n" : "";

  return Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.make(new TextEncoder().encode(stdout)),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    }),
  );
});

const run = {
  id: "infra-912",
  project: "infra",
  number: 912,
  revision: "rev",
  branch: "main",
  trust: "trusted",
  event: { _tag: "Push", branch: "main" },
  flake: "",
  mirror: "",
  mirrors: {},
  pipelineDir: "",
  system: "x86_64-linux",
} as const;

const step = (name: string) =>
  ({
    _tag: "Step",
    run,
    step: name,
    shard: null,
    attempt: 1,
    workspace: null,
    inputs: {},
    secrets: {},
    derivation: null,
    deps: null,
    files: null,
  }) as Job;

const plan = { _tag: "Plan", run, requiredChecks: [] } as Job;

/**
 * m1 takes darwin jobs, and `placed` completes once it took `darwin` of them; no agent of another platform
 * is there.
 */
const agents = (placed: Deferred.Deferred<void>, darwin: number) => ({
  run: (
    _: unknown,
    platform: string,
    options: {
      readonly onPlaced: (agent: string) => Effect.Effect<void>;
      readonly placing?: (placement: unknown) => Effect.Effect<void>;
    },
  ) =>
    platform === "aarch64-darwin"
      ? (options.placing?.({ agent: "m1" }) ?? Effect.void).pipe(
          Effect.andThen(options.onPlaced("m1")),
          Effect.andThen(
            Effect.sync(() => --darwin === 0 && Deferred.doneUnsafe(placed, Effect.void)),
          ),
          Effect.andThen(Effect.never),
        )
      : Effect.never,
  usage: () => [],
  stop: () => Effect.void,
});

const controller = (placed: Deferred.Deferred<void> = Deferred.makeUnsafe(), darwin = 1) =>
  Effect.gen(function* () {
    const runtimeDir = mkdtempSync(join(tmpdir(), "calder-idle-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => rmSync(runtimeDir, { recursive: true, force: true })),
    );

    return yield* Jobs.pipe(
      Effect.provide(
        jobs.pipe(
          Layer.provide(
            Layer.mergeAll(
              config({
                runtimeDir,
                jobs: { mode: "systemd", slots: { plans: 1, builds: 1, tasks: 1, actions: 1 } },
              }),
              Layer.succeed(Agents)(agents(placed, darwin) as unknown as Agents["Service"]),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(systemd),
              Layer.succeed(SqlClient.SqlClient)(yield* SqlClient.SqlClient),
            ),
          ),
        ),
      ),
    );
  });

describe("what a restart of the controller cuts off", () => {
  it.effect(
    "is nothing while only local steps' workers run, which the next controller adopts",
    () =>
      Effect.gen(function* () {
        const service = yield* controller();
        expect(busy(service.active(), () => false)).toEqual([]);
        yield* service
          .run(step("lint"), { pool: "trusted", adoptable: true, onEvent: () => Effect.void })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(service.active()).toHaveLength(1);
        expect(busy(service.active(), () => false)).toEqual([]);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("names the jobs no controller adopts, and deploys that hold their lease", () =>
    Effect.gen(function* () {
      const placed = yield* Deferred.make<void>();
      const service = yield* controller(placed, 2);

      const start = (spec: Job, options: Partial<Parameters<typeof service.run>[1]>) =>
        service
          .run(spec, { pool: "trusted", onEvent: () => Effect.void, ...options })
          .pipe(Effect.forkScoped);

      // Such as a plan that only reads ci.ts, and the nightly audit's on m1.
      yield* start(plan, {});
      yield* start(step("promote"), { uninterruptible: true, adoptable: false });
      yield* start(step("audit"), { platform: "aarch64-darwin" });
      // The next controller adopts a plan's and an agent's worker, and a job that waits for an agent waits again.
      yield* start(plan, { adoptable: true });
      yield* start(step("tests-darwin"), { adoptable: true, platform: "aarch64-darwin" });
      yield* start(step("bundle"), { adoptable: true, agent: true });
      yield* start(step("deploy-srv-1"), { adoptable: true });
      // The action finishes what it started, so it ends only with its result.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          service.active(),
          (job) => Deferred.succeed(job.result, { _tag: "Skipped", reason: "done" }),
          { discard: true },
        ),
      );
      yield* Deferred.await(placed);
      service
        .active()
        .find((j) => j.spec._tag === "Step" && j.spec.step === "deploy-srv-1")!.lease = {
        project: "infra",
        app: "infra",
        targets: null,
      };
      expect(busy(service.active(), () => false)).toEqual([
        "infra-912 plan starts over",
        "infra-912 promote starts over",
        "infra-912 audit on an agent starts over",
        "infra-912 deploy-srv-1 holds the deploy lease infra",
      ]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "leaves out a deploy whose agent is away past its grace, as a sleeping laptop's is, lease and all",
    () =>
      Effect.gen(function* () {
        const placed = yield* Deferred.make<void>();
        const service = yield* controller(placed);
        yield* service
          .run(step("deploy-mbp"), {
            pool: "trusted",
            platform: "aarch64-darwin",
            onEvent: () => Effect.void,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(placed);
        service.active()[0]!.lease = { project: "infra#testflight", app: "infra", targets: null };

        const agent = (state: Pick<AgentUsage, "connected" | "graced">) =>
          away({
            usage: () => [{ name: "m1", ...state } as AgentUsage],
            agentOf: () => "m1",
          });

        const held = ["infra-912 deploy-mbp holds the deploy lease infra#testflight"];
        expect(busy(service.active(), agent({ connected: true, graced: false }))).toEqual(held);
        // Agents drop out for seconds many times an hour; the job runs on meanwhile.
        expect(busy(service.active(), agent({ connected: false, graced: true }))).toEqual(held);
        expect(busy(service.active(), agent({ connected: false, graced: false }))).toEqual([]);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );
});
