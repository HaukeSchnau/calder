import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcServer from "effect/rpc/RpcServer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { Agents, make as makeAgents } from "#/controller/Agents.ts";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import * as Fleet from "#/controller/Fleet.ts";
import * as Gate from "#/controller/Gate.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { Jobs, layer as jobs, neverStarted } from "#/controller/Jobs.ts";
import * as Leases from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Projects } from "#/controller/Projects.ts";
import { handlers } from "#/controller/WorkerServer.ts";
import { agentToken } from "#/Keys.ts";
import {
  type AgentOrder,
  type ApplyJob,
  compatibility,
  type Job,
  type JobEvent,
  WorkerRpcs,
} from "#/Protocol.ts";
import { reconnecting } from "#/worker/Client.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { noEstimates, noHosts, noMirror, noReports, step } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

// On a Calder host the test's user may not hand files to the pools' groups, which the controller does.
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof NodeFs>()),
  chownSync: () => {},
}));

const unused = () => Effect.die(new Error("not used by this test"));

/** What the worker's socket gives a call while no controller listens. */
class Disconnected extends Schema.TaggedError<Disconnected>("test/Disconnected")(
  "RpcClientError",
  {},
) {}

/**
 * systemd as the controller sees it: every worker's unit starts and keeps running, and stopping one takes
 * `stop`.
 */
const systemd = (stop: (unit: string) => Effect.Effect<void>) =>
  ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args : [];
    const stdout = args.includes("ActiveState") ? "ActiveState=active\nResult=success\n" : "";

    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.as(
          args[0] === "stop" ? stop(args[1]!) : Effect.void,
          ChildProcessSpawner.ExitCode(0),
        ),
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

/** Run `run`'s deploy task `name` of project app. */
const deployStep = (run: number, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const task = {
      shell: null,
      keyBase: "k",
      inputs: [],
      interpolates: [],
      shards: null,
      each: null,
      deps: "d",
      outputs: [],
      secrets: [],
      platform: null,
      lease: true,
    };

    yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id)
      values (${`app-${run}`}, 'app', ${run}, '{"_tag":"Push","branch":"main"}', ${`rev-${run}`}, 'title', 'hauke', 1, 'trusted', 'running', 1, 't', 's')
      on conflict do nothing`;
    yield* sql`insert into run_plans (run_id, plan) values (${`app-${run}`}, '{}') on conflict do nothing`;
    yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
      values (${`app-${run}`}, ${name}, 'task', 'running', ${JSON.stringify({ ...step, name, kind: "task", needs: [], detail: name, task })}, 0, 's')`;

    return {
      _tag: "Step",
      run: {
        id: `app-${run}`,
        project: "app",
        number: run,
        revision: `rev-${run}`,
        branch: "main",
        trust: "trusted",
        event: { _tag: "Push", branch: "main" },
        flake: "",
        mirror: "",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      },
      step: name,
      shard: null,
      attempt: 1,
      workspace: null,
      inputs: {},
      secrets: {},
      derivation: null,
      deps: null,
      files: null,
    } as Extract<Job, { _tag: "Step" }>;
  });

/**
 * Controllers that run one after another over one database, behind one worker connection, as the
 * worker's socket reconnects. Each `start`s with its own `agents`.
 */
const controllers = (
  mode: "systemd" | "process",
  agents: () => Agents["Service"] = () => ({}) as unknown as Agents["Service"],
  // Never, as on srv-2, where the host switch that restarts the controller stops polkit at the same moment.
  stop: (unit: string) => Effect.Effect<void> = () => Effect.never,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runtimeDir = mkdtempSync(join(tmpdir(), "calder-restart-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => rmSync(runtimeDir, { recursive: true, force: true })),
    );

    // Jobs learns from SIGTERM that the controller stops rather than cancels its jobs; only its listeners hear this test's signal.
    const signals = (["SIGTERM", "SIGINT"] as const).map((signal) => ({
      signal,
      listeners: process.listeners(signal),
    }));

    for (const { signal } of signals) process.removeAllListeners(signal);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const { signal, listeners } of signals) {
          process.removeAllListeners(signal);

          for (const listener of listeners) process.on(signal, listener);
        }
      }),
    );

    let server: RpcServer.RpcServer<RpcGroup.Rpcs<typeof WorkerRpcs>> | undefined;

    const { client, write } = yield* RpcClient.makeNoSerialization(WorkerRpcs, {
      supportsAck: true,
      onFromClient: ({ message }) =>
        server === undefined ? Effect.fail(Disconnected.make({})) : server.write(0, message),
    });

    const published: Array<{ readonly path: string; readonly pin: string | undefined }> = [];

    const cache = {
      has: (path: string) => Effect.succeed(published.some((p) => p.path === path)),
      publish: (path: string, options?: { readonly pin?: string }) =>
        Effect.sync(() => void published.push({ path, pin: options?.pin })),
    };

    const start = Effect.gen(function* () {
      const scope = yield* Scope.make();
      const its = agents();

      const services = yield* Layer.build(
        Leases.layer.pipe(
          // Other layers start between the two in Main, so what Jobs forked runs before Leases reads.
          Layer.provideMerge(Layer.effectDiscard(Effect.yieldNow)),
          Layer.provideMerge(jobs),
          Layer.provideMerge(
            Layer.mergeAll(
              config({
                runtimeDir,
                stateDir: join(runtimeDir, "state"),
                jobs: { mode, slots: { plans: 1, builds: 1, tasks: 1, actions: 1 } },
              }),
              Layer.succeed(Agents)(its),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(systemd(stop)),
              Layer.succeed(SqlClient.SqlClient)(sql),
            ),
          ),
        ),
      ).pipe(Scope.provide(scope));

      server = yield* RpcServer.makeNoSerialization(WorkerRpcs, { onFromServer: write }).pipe(
        Effect.provide(
          handlers.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(services),
                Layer.succeed(Fleet.Fleet)({
                  deployTargets: unused,
                } as unknown as Fleet.Fleet["Service"]),
                Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
                forge.gitea({
                  head: () => Effect.succeed("rev-10"),
                } as unknown as Gitea["Service"]),
                Layer.succeed(Projects)({
                  get: () => ({ name: "app", repo: "schnau/app", defaultBranch: "main" }),
                } as unknown as Projects["Service"]),
                Layer.succeed(Cache)(cache as unknown as Cache["Service"]),
                Layer.succeed(Comments)({} as unknown as Comments["Service"]),
                noHosts,
                noMirror,
                noEstimates,
                noReports,
              ),
            ),
          ),
        ),
        Scope.provide(scope),
      );

      return {
        jobs: Context.get(services, Jobs),
        leases: Context.get(services, Leases.Leases),
        agents: its,
        scope,
        stop: Effect.suspend(() => {
          server = undefined;

          return Scope.close(scope, Exit.void);
        }),
      };
    });

    return { start, client, runtimeDir, published };
  });

/**
 * Two controllers, one after the other, behind one worker connection: deploy-srv-2 of run 10 holds the
 * lease, deploy-srv-1 waits for it, and deploy-srv-2's switch restarts the controller.
 */
const restartedWith = (stop?: (unit: string) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const { start, client, runtimeDir, published } = yield* controllers("systemd", undefined, stop);
    const before = yield* start;

    for (const name of ["deploy-srv-2", "deploy-srv-1"]) {
      const spec = yield* deployStep(10, name);
      yield* before.jobs
        .run(spec, {
          pool: "trusted",
          adoptable: true,
          onEvent: () => Effect.void,
          // What the slot reserved of this host's memory, which the controller after the restart reserves again.
          reserved: name === "deploy-srv-2" ? 3 * 1024 ** 3 : null,
        })
        .pipe(Effect.forkIn(before.scope));
    }

    // An action, which finishes what it started however its run ends.
    yield* before.jobs
      .run(yield* deployStep(10, "promote"), {
        pool: "trusted",
        adoptable: true,
        uninterruptible: true,
        onEvent: () => Effect.void,
      })
      .pipe(Effect.forkIn(before.scope));

    // A plan, with the records it fetches as it starts.
    const plan = {
      ...(yield* deployStep(11, "plan")),
      _tag: "Plan",
      records: { "packages.x86_64-linux.app": [] },
    } as unknown as Job;

    yield* before.jobs
      .run(plan, { pool: "trusted", adoptable: true, onEvent: () => Effect.void })
      .pipe(Effect.forkIn(before.scope));
    yield* Effect.yieldNow;

    const job = (name: string) =>
      before.jobs.active().find((j) => j.spec._tag === "Step" && j.spec.step === name)!.id;

    const auth = (id: string) => ({
      job: id,
      token: readFileSync(join(runtimeDir, "jobs", `${id}.token`), "utf8"),
    });

    const srv2 = job("deploy-srv-2");
    const srv1 = job("deploy-srv-1");
    expect((yield* client.fleetAcquire({ ...auth(srv2), project: "app" }))._tag).toBe("Held");

    const waiting = yield* reconnecting(
      client.fleetAcquire({ ...auth(srv1), project: "app" }),
    ).pipe(Effect.forkChild);

    // Its latest log line before the restart, which `calder status` still shows after it.
    yield* client.events({
      ...auth(srv2),
      events: [{ _tag: "Log", stream: "stdout", text: "building", timestamp: 1_000 }],
    });

    yield* Effect.yieldNow;
    process.emit("SIGTERM");
    // The stop leaves every worker to the next controller instead of waiting for systemd or for the action.
    const stopped = yield* before.stop.pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(stopped.pollUnsafe()).toBeDefined();

    // The next controller adopts both workers; deploy-srv-2 still holds the lease, and deploy-srv-1 waits again.
    const after = yield* start;
    yield* TestClock.adjust("5 seconds");
    expect(after.leases.holder("app")?.job).toBe(srv2);
    expect(waiting.pollUnsafe()).toBeUndefined();

    return { client, auth, srv1, srv2, waiting, after, published };
  });

const restarted = restartedWith();

describe("a controller restart", () => {
  it.effect(
    "adopts a plan's worker too, which the journal keeps without the records it fetched",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { after } = yield* restarted;

        expect(
          after.jobs
            .adopted()
            .map((a) => a.spec._tag)
            .toSorted(),
        ).toEqual(["Plan", "Step", "Step", "Step"]);

        const [row] = yield* sql<{
          spec: string;
        }>`select spec from jobs where spec like '%"Plan"%'`;

        expect(JSON.parse(row!.spec)).not.toHaveProperty("records");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "keeps the deploy lease with the step whose deploy restarted it, and the waiting step gets it once that step ends",
    () =>
      Effect.gen(function* () {
        const { srv1, srv2, waiting, after } = yield* restarted;

        // Once deploy-srv-2's worker ends, the lease goes to deploy-srv-1.
        const reattached = yield* after.jobs
          .reattach(srv2, () => Effect.void)
          .pipe(Effect.forkChild);

        yield* Effect.yieldNow;
        yield* Deferred.succeed(after.jobs.get(srv2)!.result, {
          _tag: "Skipped",
          reason: "deployed",
        });
        yield* Fiber.join(reattached);
        expect((yield* Fiber.join(waiting))._tag).toBe("Held");
        expect(after.leases.holder("app")?.job).toBe(srv1);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "lets the step that holds the lease go on deploying, and hand the lease on, after the restart",
    () =>
      Effect.gen(function* () {
        const { client, auth, srv1, srv2, waiting, after, published } = yield* restarted;

        // deploy-srv-2's release goes to the cache as its artifact's release.
        const path = "/nix/store/0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c-app";
        yield* client.cachePublish({ ...auth(srv2), path, artifact: "APP" });
        expect(published).toEqual([{ path, pin: "app-deploy-srv-2-app" }]);

        // Done deploying, it lets go of the lease, which goes to deploy-srv-1 while deploy-srv-2's worker still runs.
        yield* client.fleetRelease(auth(srv2));
        expect((yield* Fiber.join(waiting))._tag).toBe("Held");
        expect(after.leases.holder("app")?.job).toBe(srv1);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("keeps what an adopted worker's slot reserved of this host's memory", () =>
    Effect.gen(function* () {
      const { srv1, srv2, after } = yield* restarted;
      const reserved = new Map(after.jobs.adopted().map((a) => [a.id, a.reserved]));
      expect([reserved.get(srv2), reserved.get(srv1)]).toEqual([3 * 1024 ** 3, null]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("gives a worker it abandons to no step that reattaches meanwhile", () =>
    Effect.gen(function* () {
      const { srv2, after } = yield* restarted;

      // It stops the worker's unit meanwhile.
      yield* after.jobs.abandon(srv2).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const reattached = yield* after.jobs.reattach(srv2, () => Effect.void);

      expect(reattached.result).toEqual({ _tag: "Died", message: "the adopted worker is gone" });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("stops the workers no step took, also when one is taken while another stops", () =>
    Effect.gen(function* () {
      const stopped: Array<string> = [];
      const slow = yield* Deferred.make<void>();

      const { srv1, srv2, after } = yield* restartedWith((unit) =>
        Effect.andThen(
          Effect.sync(() => stopped.push(unit)),
          stopped.length === 0 ? Deferred.await(slow) : Effect.void,
        ),
      );

      const others = after.jobs
        .adopted()
        .map((a) => a.id)
        .filter((id) => id !== srv1);

      yield* TestClock.adjust("10 minutes");
      // The sweep waits for srv2's unit to stop while srv1's step comes, and ends.
      expect(stopped).toEqual([expect.stringContaining(srv2)]);
      yield* Deferred.succeed(after.jobs.get(srv1)!.result, {
        _tag: "Skipped",
        reason: "deployed",
      });
      yield* after.jobs.reattach(srv1, () => Effect.void);
      yield* Deferred.succeed(slow, undefined);
      yield* TestClock.adjust("1 second");
      expect(stopped).toEqual(others.map((id) => expect.stringContaining(id)));
      expect(after.jobs.adopted()).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "gives back what a worker held once it finished, before its step takes its result",
    () =>
      Effect.gen(function* () {
        const { client, auth, srv1, srv2, waiting, after, published } = yield* restarted;
        const free = yield* after.jobs.settled(srv2).pipe(Effect.forkChild);
        const released = yield* after.jobs.released(srv2).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(free.pollUnsafe()).toBeUndefined();

        yield* client.finish({
          ...auth(srv2),
          result: { _tag: "Passed", value: null, outputs: {}, key: null },
        });
        yield* Fiber.join(free);
        expect((yield* Fiber.join(waiting))._tag).toBe("Held");
        expect(after.leases.holder("app")?.job).toBe(srv1);
        expect(released.pollUnsafe()).toBeUndefined();
        // It publishes nothing any more, now that another deploys.
        const path = "/nix/store/0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c-app";
        const publish = client.cachePublish({ ...auth(srv2), path, artifact: "APP" });
        expect((yield* Effect.exit(publish))._tag).toBe("Failure");
        expect(published).toEqual([]);

        expect((yield* after.jobs.reattach(srv2, () => Effect.void)).result._tag).toBe("Passed");
        yield* Fiber.join(released);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  // Its job may run again for it, beside a worker whose own code claimed it and runs on.
  it.effect("takes a worker's own word that it died, but not that it is gone", () =>
    Effect.gen(function* () {
      const { client, auth, srv2, after } = yield* restarted;
      yield* client.finish({
        ...auth(srv2),
        result: { _tag: "Died", message: "a defect", killed: true, exited: true },
      });

      expect((yield* after.jobs.reattach(srv2, () => Effect.void)).result).toEqual({
        _tag: "Died",
        message: "a defect",
      });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("keeps the lease of a worker its step timed out until the worker stopped", () =>
    Effect.gen(function* () {
      const stop = yield* Deferred.make<void>();
      const { srv1, srv2, waiting, after } = yield* restartedWith(() => Deferred.await(stop));

      const reattached = yield* after.jobs
        .reattach(srv2, () => Effect.void, 60_000)
        .pipe(Effect.forkChild);

      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("7 minutes");
      expect(after.jobs.get(srv2)).toBeDefined();
      expect(yield* Deferred.isDone(after.jobs.get(srv2)!.result)).toBe(true);
      expect(waiting.pollUnsafe()).toBeUndefined();
      expect(after.leases.holder("app")?.job).toBe(srv2);

      yield* Deferred.succeed(stop, undefined);
      yield* TestClock.adjust("15 seconds");
      expect((yield* Fiber.join(reattached)).result).toMatchObject({ tag: "TimedOut" });
      expect((yield* Fiber.join(waiting))._tag).toBe("Held");
      expect(after.leases.holder("app")?.job).toBe(srv1);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("keeps when an adopted worker wrote its latest log line", () =>
    Effect.gen(function* () {
      const { srv1, srv2, after } = yield* restarted;
      expect(after.jobs.get(srv2)?.said).toBe(1_000);
      expect(after.jobs.get(srv1)?.said).toBeUndefined();
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("hands the step the events that come while it takes those that came before", () =>
    Effect.gen(function* () {
      const { client, auth, srv2, after } = yield* restarted;
      const logged: Array<string> = [];

      const send = (text: string) =>
        client.events({
          ...auth(srv2),
          events: [{ _tag: "Log", stream: "stdout", text, timestamp: 2_000 }],
        });

      yield* send("before");

      const reattached = yield* after.jobs
        .reattach(srv2, (event) =>
          Effect.gen(function* () {
            if (event._tag !== "Log") return;
            logged.push(event.text);

            if (event.text === "before") yield* send("meanwhile").pipe(Effect.orDie);
          }),
        )
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      yield* send("after");
      expect(logged).toEqual(["before", "meanwhile", "after"]);
      yield* Deferred.succeed(after.jobs.get(srv2)!.result, {
        _tag: "Skipped",
        reason: "deployed",
      });
      yield* Fiber.join(reattached);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("logs a batch of events that the worker sent again once", () =>
    Effect.gen(function* () {
      const { client, auth, srv2, after } = yield* restarted;
      const logged: Array<string> = [];

      const reattached = yield* after.jobs
        .reattach(srv2, (event) =>
          Effect.sync(() => {
            if (event._tag === "Log") logged.push(event.text);
          }),
        )
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow;

      const send = (batch: number, text: string) =>
        client.events({
          ...auth(srv2),
          events: [{ _tag: "Log", stream: "calder", text, timestamp: 1 }],
          batch,
        });

      // The connection dropped before the controller answered, so the worker sends batch 1 again.
      yield* send(1, "Still evaluating after 7 min 0 s");
      yield* send(1, "Still evaluating after 7 min 0 s");
      yield* send(2, "Still evaluating after 10 min 0 s");
      expect(logged).toEqual([
        "Still evaluating after 7 min 0 s",
        "Still evaluating after 10 min 0 s",
      ]);
      yield* Deferred.succeed(after.jobs.get(srv2)!.result, {
        _tag: "Skipped",
        reason: "deployed",
      });
      yield* Fiber.join(reattached);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "gives each loss of the controller a fresh 15 minutes, once a controller took a try for a minute",
    () =>
      Effect.gen(function* () {
        let tries = 0;

        // The controller is away, then a restarted one takes the call for 10 minutes, as a lease wait, and stops; no other comes back.
        const call = Effect.suspend(() => {
          tries++;

          return tries === 2
            ? Effect.sleep("10 minutes").pipe(Effect.andThen(Effect.interrupt))
            : Effect.fail(Disconnected.make({}));
        });

        const result = yield* reconnecting(call).pipe(Effect.forkChild);
        yield* TestClock.adjust("24 minutes");
        expect(result.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("2 minutes");
        expect(Exit.isFailure(result.pollUnsafe()!)).toBe(true);
      }),
  );

  it.effect("lets a cancelled worker stop a call that may be interrupted at once", () =>
    Effect.gen(function* () {
      const call = yield* reconnecting(Effect.never).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(call);
      expect(Exit.hasInterrupts(call.pollUnsafe()!)).toBe(true);
    }),
  );
});

/** m1's agent connecting to a controller, saying it still runs `running`; collects the orders it gets. */
const m1 = (agents: Agents["Service"], running: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const orders: Array<AgentOrder> = [];

    const fiber = yield* agents
      .connect(
        { token: agentToken("key", "m1"), name: "m1" },
        { platform: "aarch64-darwin", slots: 2, running, build: "b", compatibility },
        0,
      )
      .pipe(
        Stream.runForEach((order) => Effect.sync(() => orders.push(order))),
        Effect.forkChild,
      );

    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

    return { orders, fiber };
  });

/**
 * m1's agent deploys app's iOS build under the project's lease when the controller restarts, and its
 * worker runs on. The next controller starts with m1 away.
 */
const restartOnM1 = <E>(
  meanwhile: (
    client: Effect.Success<ReturnType<typeof controllers>>["client"],
    auth: { readonly job: string; readonly token: string },
  ) => Effect.Effect<void, E>,
  /** The deploy's point of no return (Jobs `gate`), if it has one. */
  gate?: Gate.Gate,
) =>
  Effect.gen(function* () {
    const { start, client } = yield* controllers("process", () => makeAgents("key"));
    const before = yield* start;
    const mac = yield* m1(before.agents, []);

    yield* before.jobs
      .run(
        { ...(yield* deployStep(10, "ship-ios")), run: { ...(yield* deployStep(10, "x")).run } },
        {
          pool: "trusted",
          platform: "aarch64-darwin",
          adoptable: true,
          // A deploy, which would repeat what it did if it ran again.
          keepsResult: true,
          onEvent: () => Effect.void,
          ...(gate === undefined ? {} : { gate }),
        },
      )
      .pipe(Effect.forkIn(before.scope));
    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

    const [start1] = mac.orders as Array<Extract<AgentOrder, { _tag: "Start" }>>;
    const auth = { job: start1!.job, token: start1!.token };
    expect((yield* client.fleetAcquire({ ...auth, project: "app" }))._tag).toBe("Held");
    yield* meanwhile(client, auth);

    process.emit("SIGTERM");
    yield* before.stop;
    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
    // The stopping controller leaves the worker to the next one.
    expect(mac.orders.map((o) => o._tag)).toEqual(["Start"]);
    yield* Fiber.interrupt(mac.fiber);

    const after = yield* start;

    return { client, auth, after };
  });

const restartedOnM1 = restartOnM1(() => Effect.void);

describe("a controller restart under an agent's worker", () => {
  it.effect("is no cancel, which waits for an action on an agent to finish", () =>
    Effect.gen(function* () {
      const { start, client } = yield* controllers("process", () => makeAgents("key"));
      const before = yield* start;
      const mac = yield* m1(before.agents, []);

      const action = yield* before.jobs
        .run(yield* deployStep(10, "promote"), {
          pool: "trusted",
          platform: "aarch64-darwin",
          adoptable: true,
          uninterruptible: true,
          keepsResult: true,
          onEvent: () => Effect.void,
        })
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

      const [started] = mac.orders as Array<Extract<AgentOrder, { _tag: "Start" }>>;
      const cancel = yield* Fiber.interrupt(action).pipe(Effect.forkChild);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      expect(cancel.pollUnsafe()).toBeUndefined();

      yield* client.finish({
        job: started!.job,
        token: started!.token,
        result: { _tag: "Passed", value: null, outputs: {}, key: null },
      });
      yield* Fiber.join(cancel);
      expect(mac.orders.map((o) => o._tag)).toEqual(["Start"]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  // Its worker asks only after the restart, such as one whose agent was away meanwhile.
  it.effect("refuses the worker of a deploy a supersede withdrew before the restart", () =>
    Effect.gen(function* () {
      const gate = Gate.make();

      const { client, auth, after } = yield* restartOnM1(
        (client, auth) => client.stoppable(auth).pipe(Effect.andThen(gate.withdraw)),
        gate,
      );

      expect(after.jobs.adopted()).toEqual([]);
      expect(Exit.isFailure(yield* Effect.exit(client.pass(auth)))).toBe(true);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  // Such as a failure before its upload, which the supersede that withdrew it made moot.
  it.effect("drops the result of a deploy a supersede withdrew, which no restart replays", () =>
    Effect.gen(function* () {
      const gate = Gate.make();

      const { after } = yield* restartOnM1(
        (client, auth) =>
          Effect.gen(function* () {
            yield* client.stoppable(auth);
            yield* client.finish({
              ...auth,
              result: { _tag: "Failed", error: null, tag: "TaskFailed", message: "", key: null },
            });
            yield* gate.withdraw;
          }),
        gate,
      );

      expect(after.jobs.adopted()).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "takes the result its worker reported before the restart, though the worker exited since",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const { auth, after } = yield* restartOnM1((client, auth) =>
          client.finish({
            ...auth,
            result: { _tag: "Passed", value: null, outputs: {}, key: null },
          }),
        );

        expect(after.jobs.adopted()).toEqual([
          expect.objectContaining({ id: auth.job, finished: true }),
        ]);
        yield* m1(after.agents, []);
        const done = yield* after.jobs.reattach(auth.job, () => Effect.void);
        expect(done.result._tag).toBe("Passed");
        // Until its step's outcome commits (Rows `forgetJobs`).
        expect(yield* sql`select id from jobs`).toHaveLength(1);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "takes the worker over with its deploy lease, and the worker's result once its agent is back",
    () =>
      Effect.gen(function* () {
        const { client, auth, after } = yield* restartedOnM1;

        expect(after.jobs.adopted()).toEqual([
          expect.objectContaining({
            id: auth.job,
            placement: expect.objectContaining({ agent: "m1", deploy: false }),
          }),
        ]);
        expect(after.leases.holder("app")?.job).toBe(auth.job);

        // Its agent reports the worker, which the controller knows, so it stops nothing.
        const back = yield* m1(after.agents, [auth.job]);
        expect(back.orders).toEqual([]);

        const reattached = yield* after.jobs
          .reattach(auth.job, () => Effect.void)
          .pipe(Effect.forkChild);

        // The worker asks for the lease it holds and reports its result to the next controller.
        expect((yield* client.fleetAcquire({ ...auth, project: "app" }))._tag).toBe("Held");
        yield* client.finish({
          ...auth,
          result: { _tag: "Passed", value: null, outputs: {}, key: null },
        });
        expect((yield* Fiber.join(reattached)).result._tag).toBe("Passed");
        expect(after.leases.holder("app")).toBeUndefined();
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "runs the job again whose worker asks for it only after the restart, since the journal keeps no secrets",
    () =>
      Effect.gen(function* () {
        const { client, auth, after } = yield* restartedOnM1;

        const reattached = yield* after.jobs
          .reattach(auth.job, () => Effect.void)
          .pipe(Effect.forkChild);

        const asked = yield* Effect.exit(client.job(auth));
        expect(asked._tag).toBe("Failure");
        expect((yield* Fiber.join(reattached)).result).toEqual({
          _tag: "Lost",
          message: "the controller restarted before the worker fetched its job",
        });
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "keeps it in the journal that an apply's worker asked only after the restart, for the controller after that",
    () =>
      Effect.gen(function* () {
        const { start, client } = yield* controllers("process", () => makeAgents("key"));
        const before = yield* start;
        const mac = yield* m1(before.agents, []);

        const apply: ApplyJob = {
          _tag: "Apply",
          host: "m1",
          fence: 0,
          system: `/nix/store/${"b".repeat(32)}-darwin-system-m1`,
          probes: { units: [], urls: [], withinMs: 1000 },
          trial: { run: "fleet-1", step: "drill-m1" },
        };

        yield* before.jobs
          .run(apply, {
            pool: "trusted",
            platform: "aarch64-darwin",
            adoptable: true,
            keepsResult: true,
            onEvent: () => Effect.void,
          })
          .pipe(Effect.forkIn(before.scope));
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
        const [started] = mac.orders as Array<Extract<AgentOrder, { _tag: "Start" }>>;
        const auth = { job: started!.job, token: started!.token };
        process.emit("SIGTERM");
        yield* before.stop;
        yield* Fiber.interrupt(mac.fiber);

        const after = yield* start;

        const reattached = yield* after.jobs
          .reattach(auth.job, () => Effect.void)
          .pipe(Effect.forkChild);

        expect((yield* Effect.exit(client.job(auth)))._tag).toBe("Failure");
        expect(neverStarted((yield* Fiber.join(reattached)).result)).toBe(true);

        // One that dies before the host's reconciler recorded it leaves the next one that answer.
        process.emit("SIGTERM");
        yield* after.stop;
        const next = yield* start;
        expect(next.jobs.adopted()).toMatchObject([{ id: auth.job, finished: true }]);
        const again = yield* next.jobs.reattach(auth.job, () => Effect.void);
        expect(neverStarted(again.result)).toBe(true);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "hands the step the test results its worker sent before the restart, and takes none of them twice",
    () =>
      Effect.gen(function* () {
        const failing: JobEvent = {
          _tag: "Tests",
          results: [
            {
              file: "ios.test.ts",
              suite: "",
              name: "signs",
              status: "failed",
              durationMs: 5,
              message: "expected a signature",
            },
          ],
        };

        const { client, auth, after } = yield* restartOnM1((client, auth) =>
          client.events({ ...auth, events: [failing], batch: 1 }),
        );

        const seen: Array<JobEvent> = [];

        const reattached = yield* after.jobs
          .reattach(auth.job, (event) => Effect.sync(() => void seen.push(event)))
          .pipe(Effect.forkChild);

        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
        expect(seen).toEqual([failing]);
        // The worker sends the batch again, as one whose answer the restart cut off does.
        yield* client.events({ ...auth, events: [failing], batch: 1 });
        expect(seen).toEqual([failing]);
        yield* client.finish({
          ...auth,
          result: { _tag: "Passed", value: null, outputs: {}, key: null },
        });
        yield* Fiber.join(reattached);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("answers a batch the worker sent again only once the first try's events are in", () =>
    Effect.gen(function* () {
      const { client, auth, after } = yield* restartedOnM1;
      const handed = yield* Deferred.make<void>();
      const seen: Array<JobEvent> = [];

      const reattached = yield* after.jobs
        .reattach(auth.job, (event) =>
          Effect.sync(() => void seen.push(event)).pipe(Effect.andThen(Deferred.await(handed))),
        )
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

      const send = client.events({
        ...auth,
        events: [{ _tag: "Attempt", attempt: 2, reason: "flaky" }],
        batch: 1,
      });

      const first = yield* Effect.forkChild(send);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      const again = yield* Effect.forkChild(send);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      expect(again.pollUnsafe()).toBeUndefined();

      yield* Deferred.succeed(handed, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(again);
      expect(seen).toHaveLength(1);
      yield* client.finish({
        ...auth,
        result: { _tag: "Passed", value: null, outputs: {}, key: null },
      });
      yield* Fiber.join(reattached);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("keeps a result that came after the restart for a step that takes it late", () =>
    Effect.gen(function* () {
      const { client, auth, after } = yield* restartedOnM1;
      const mac = yield* m1(after.agents, [auth.job]);
      const result = { _tag: "Passed", value: "done", outputs: {}, key: null } as const;

      yield* client.finish({ ...auth, result });
      // Its run is driven again only after Jobs stopped the workers no step took.
      yield* TestClock.adjust("25 minutes");
      expect((yield* after.jobs.reattach(auth.job, () => Effect.void)).result).toEqual(result);
      expect(mac.orders).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("gives back the lease of a worker that finished while the controller stopped", () =>
    Effect.gen(function* () {
      const { client, auth, after } = yield* restartOnM1((client, auth) =>
        Effect.andThen(
          Effect.sync(() => process.emit("SIGTERM")),
          client.finish({
            ...auth,
            result: { _tag: "Passed", value: null, outputs: {}, key: null },
          }),
        ),
      );

      expect(after.jobs.adopted()).toEqual([
        expect.objectContaining({ id: auth.job, finished: true }),
      ]);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      expect(after.leases.holder("app")).toBeUndefined();
      const path = "/nix/store/0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c-app";
      const publish = client.cachePublish({ ...auth, path, artifact: "APP" });
      expect((yield* Effect.exit(publish))._tag).toBe("Failure");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("lets go of a result no step took once its run ended", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { client, auth, after } = yield* restartedOnM1;
      yield* m1(after.agents, [auth.job]);

      yield* client.finish({
        ...auth,
        result: { _tag: "Passed", value: null, outputs: {}, key: null },
      });
      yield* TestClock.adjust("15 minutes");
      expect(after.jobs.adopted().map((a) => a.id)).toEqual([auth.job]);

      yield* sql`update runs set status = 'cancelled', finished_at = 2 where id = 'app-10'`;
      yield* TestClock.adjust("10 minutes");
      expect(after.jobs.adopted()).toEqual([]);
      yield* after.jobs.released(auth.job);
      expect(yield* sql`select id from jobs`).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("stops a worker that still runs once no step took it for 10 minutes", () =>
    Effect.gen(function* () {
      const { auth, after } = yield* restartedOnM1;
      const mac = yield* m1(after.agents, [auth.job]);
      yield* TestClock.adjust("9 minutes");
      expect(mac.orders).toEqual([]);
      yield* TestClock.adjust("1 minute");
      expect(mac.orders).toEqual([{ _tag: "Stop", job: auth.job }]);
      expect(after.jobs.adopted()).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("lets go of the worker when its step stops waiting while its events replay", () =>
    Effect.gen(function* () {
      const { client, auth, after } = yield* restartedOnM1;
      yield* client.events({
        ...auth,
        events: [{ _tag: "Log", stream: "stdout", text: "signing", timestamp: 2_000 }],
      });

      const reattached = yield* after.jobs
        .reattach(auth.job, () => Effect.never)
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      yield* Fiber.interrupt(reattached);
      yield* after.jobs.settled(auth.job);
      expect(after.jobs.get(auth.job)).toBeUndefined();
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("counts the worker lost when its agent comes back without it", () =>
    Effect.gen(function* () {
      const { auth, after } = yield* restartedOnM1;

      const reattached = yield* after.jobs
        .reattach(auth.job, () => Effect.void)
        .pipe(Effect.forkChild);

      yield* m1(after.agents, []);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(reattached)).result).toEqual({
        _tag: "Lost",
        message: "the agent lost the worker",
      });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("drops a job that still waited for an agent, which no worker runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { start } = yield* controllers("process", () => makeAgents("key"));
      const before = yield* start;

      yield* before.jobs
        .run(yield* deployStep(10, "ship-ios"), {
          pool: "trusted",
          platform: "aarch64-darwin",
          adoptable: true,
          onEvent: () => Effect.void,
        })
        .pipe(Effect.forkIn(before.scope));
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      expect(yield* sql`select id from jobs`).toHaveLength(1);

      process.emit("SIGTERM");
      yield* before.stop;
      const after = yield* start;
      expect(after.jobs.adopted()).toEqual([]);
      expect(yield* sql`select id from jobs`).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );
});
