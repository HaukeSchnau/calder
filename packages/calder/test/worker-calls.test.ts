import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import { Fleet } from "#/controller/Fleet.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { type ActiveJob, Jobs, notStarted } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Projects } from "#/controller/Projects.ts";
import * as WorkerServer from "#/controller/WorkerServer.ts";
import { type JobResult, WorkerRpcs } from "#/Protocol.ts";
import { layerClient } from "#/worker/Client.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { layer as sqlite } from "./sqlite.ts";
import { noEstimates, noHosts, noMirror, noReports } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** A deploy of run fleet-1753 on an agent, which the worker server takes calls of. */
const deploy = Effect.gen(function* () {
  const job: ActiveJob = {
    id: "deploy-tower@1753",
    tokenHash: "",
    delivering: Semaphore.makeUnsafe(1),
    spec: {
      _tag: "Step",
      run: { id: "fleet-1753", project: "fleet", branch: "main", trust: "trusted" },
      step: "deploy-tower",
    } as ActiveJob["spec"],
    pool: "default-branch",
    template: "calder-job-default-branch",
    remote: true,
    persisted: true,
    running: true,
    onEvent: () => Effect.void,
    result: yield* Deferred.make<JobResult>(),
    samples: [],
    scope: undefined as unknown as ActiveJob["scope"],
    lease: undefined,
  };

  return job;
});

describe("the worker server", () => {
  // Effect's RpcServer sends a call's defect to the whole connection by default, which the worker's client
  // fails every call in flight with: on 8 Dec a deploy's failed publish took its result down with it.
  it.live("fails only the worker call that dies, not the worker's others in flight", () =>
    Effect.gen(function* () {
      const runtimeDir = mkdtempSync(join(tmpdir(), "calder-worker-calls-"));
      const job = yield* deploy;
      const head = yield* Deferred.make<string>();

      const services = Layer.mergeAll(
        config({ runtimeDir }),
        Layer.succeed(Jobs)({ authorize: () => Effect.succeed(job) } as unknown as Jobs["Service"]),
        Layer.succeed(Leases)({} as unknown as Leases["Service"]),
        Layer.succeed(Fleet)({} as unknown as Fleet["Service"]),
        Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
        // Gitea answers the worker's ask for its branch's head only once the publish died.
        forge.gitea({ head: () => Deferred.await(head) } as unknown as Gitea["Service"]),
        Layer.succeed(Projects)({
          get: () => ({
            name: "fleet",
            repo: "schnau/fleet",
            defaultBranch: "main",
            targets: null,
            secrets: {},
          }),
        } as unknown as Projects["Service"]),
        Layer.succeed(Cache)({} as unknown as Cache["Service"]),
        Layer.succeed(Comments)({} as unknown as Comments["Service"]),
        noHosts,
        noEstimates,
        noReports,
        noMirror,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
          {} as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"],
        ),
      );

      yield* Layer.build(WorkerServer.layer.pipe(Layer.provide(services), Layer.provide(sqlite)));

      const socket = yield* Layer.build(layerClient(join(runtimeDir, "worker.sock")));
      const client = yield* RpcClient.make(WorkerRpcs).pipe(Effect.provideContext(socket));

      const auth = { job: job.id, token: "" };

      const asked = yield* Effect.forkChild(
        Effect.exit(client.gitHead({ ...auth, branch: "main" })),
        { startImmediately: true },
      );

      yield* Effect.sleep("100 millis");
      // A path that isn't in the store makes the publish die before it runs anything.
      const published = yield* Effect.exit(client.cachePublish({ ...auth, path: "/tmp/system" }));
      yield* Deferred.succeed(head, "d31f3c4edb15");

      expect(Exit.isFailure(published) && Cause.pretty(published.cause)).toContain(
        "not a store path: /tmp/system",
      );
      expect(yield* Fiber.join(asked)).toEqual(Exit.succeed("d31f3c4edb15"));
    }).pipe(Effect.scoped),
  );

  // The lock bump's restart adopts a deploy that a controller before promotions placed: its worker held the
  // host's lease, whose row migration 0043 dropped, or still asks for it.
  it.live(
    "lets a deploy from before promotions that held its lease go on, and promotes one that still asks for it",
    () =>
      Effect.gen(function* () {
        const runtimeDir = mkdtempSync(join(tmpdir(), "calder-worker-calls-"));
        const job = yield* deploy;
        const system = `/nix/store/${"d".repeat(32)}-nixos-system-tower`;

        job.spec = {
          ...job.spec,
          deploy: { host: "tower", system, probes: { units: [], urls: [], withinMs: 1000 } },
        } as ActiveJob["spec"];

        const services = Layer.mergeAll(
          config({ runtimeDir }),
          Layer.succeed(Jobs)({
            authorize: () => Effect.succeed(job),
          } as unknown as Jobs["Service"]),
          Layer.succeed(Leases)({} as unknown as Leases["Service"]),
          Layer.succeed(Fleet)({} as unknown as Fleet["Service"]),
          Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
          forge.gitea({} as unknown as Gitea["Service"]),
          Layer.succeed(Projects)({} as unknown as Projects["Service"]),
          // Nothing publishes: its system is in the cache already.
          Layer.succeed(Cache)({} as unknown as Cache["Service"]),
          Layer.succeed(Comments)({} as unknown as Comments["Service"]),
          noHosts,
          noEstimates,
          noReports,
          noMirror,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
            {} as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"],
          ),
        );

        yield* Layer.build(WorkerServer.layer.pipe(Layer.provide(services), Layer.provide(sqlite)));
        const socket = yield* Layer.build(layerClient(join(runtimeDir, "worker.sock")));
        const client = yield* RpcClient.make(WorkerRpcs).pipe(Effect.provideContext(socket));
        const auth = { job: job.id, token: "" };

        // As before promotions: its own system only, which the cache has, and its job goes on.
        expect(yield* Effect.exit(client.cachePublish({ ...auth, path: system }))).toEqual(
          Exit.succeed(undefined),
        );
        expect(
          Exit.isFailure(
            yield* Effect.exit(client.cachePublish({ ...auth, path: `${system}-other` })),
          ),
        ).toBe(true);
        expect(Deferred.isDoneUnsafe(job.result)).toBe(false);

        // One that never got the lease switched nothing: its job never started, and its step promotes.
        expect(
          Exit.isFailure(yield* Effect.exit(client.fleetAcquire({ ...auth, project: "fleet" }))),
        ).toBe(true);
        expect(yield* Deferred.await(job.result)).toEqual(notStarted);
      }).pipe(Effect.scoped),
  );
});
