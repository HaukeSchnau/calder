// The controller's coordination (Workflow and RunsCore, with Leases) in a simulated world that outlives it:
// workers that keep running while the controller is gone, agents that reconnect, Gitea, the Nix store's
// roots, and the database. A scenario kills the controller at a statement, starts the next one over the
// same database, and checks what has to hold however the controller dies (`Violation`).
//
// The controller reads the time with Date.now(), so the world runs on the real clock, in milliseconds.
import type { Domain } from "@calder-ci/api";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as References from "effect/References";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  type AgentUsage,
  Agents,
  make as makeAgents,
  type Placement,
} from "#/controller/Agents.ts";
import * as Cache from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import { migrations } from "#/controller/Db.ts";
import { Fleet } from "#/controller/Fleet.ts";
import { type ActiveJob, type Adopted, Jobs } from "#/controller/Jobs.ts";
import * as Leases from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import type { RunsCore } from "#/controller/Runs.ts";
import {
  InfrastructureRetries,
  layerCore,
  RouseAfterStart,
  SpillEvery,
} from "#/controller/Runs.ts";
import * as Statuses from "#/controller/Statuses.ts";
import { Telemetry } from "#/controller/Telemetry.ts";
import * as Workflow from "#/controller/Workflow.ts";
import { handlers } from "#/controller/WorkerServer.ts";
import { taskKey } from "#/Keys.ts";
import {
  compatibility,
  type Job,
  type JobResult,
  type PlannedStep,
  type PlanSpec,
  type Pool,
  Unauthorized,
  WorkerRpcs,
} from "#/Protocol.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { step as fields, noHosts, unused } from "./drive.ts";
import { clientOf, type Rows as Found } from "./sqlite.ts";

/** Something that must never happen, however the controller dies. */
export interface Violation {
  /**
   * `swept`: a worker the last controller adopted that no step reattached nor abandoned by the time every
   * run ended, so only Jobs' sweep stops it, 10 minutes after the restart. It doesn't model that deadline.
   */
  readonly invariant: "twice" | "lost" | "lease" | "unpinned" | "unended" | "redone" | "swept";
  readonly detail: string;
}

/** How the controller dies or is slowed. */
export interface Faults {
  /**
   * Kills the controller before or after a statement: its `n`th of all controllers so far, the `seen`th
   * with this text. A statement inside a transaction that hasn't committed is lost, as SQLite rolls back an
   * open transaction of a process that died. `contended` lists the workers that waited for a lease.
   */
  readonly kill?: (
    statement: { readonly n: number; readonly sql: string; readonly seen: number },
    world: World,
  ) => "before" | "after" | undefined;
  /** Extra milliseconds a statement takes, during which it holds the database, as a cold read does. */
  readonly slow?: (sql: string) => number;
  /** Milliseconds Gitea takes to take a commit status, or `never` for a Gitea that doesn't answer. */
  readonly gitea?: (context: string, state: string) => number | "never";
  /**
   * How Gitea answers the `n`th controller's ask for a branch's head, which it gives at once by default, or
   * after so many milliseconds.
   */
  readonly head?: (controller: number) => "fails" | "never" | number | undefined;
  /**
   * Stops the first controller as systemd stops srv-2's, once a worker's publish runs on it: the SIGTERM
   * reaches the controller's whole cgroup, so the publish's command exits with 143 at once, and the controller
   * still answers its workers for `answering` ms before it is gone. On 8 Dec srv-2's answered for 20 s.
   */
  readonly stopWhilePublishing?: { readonly answering: number };
}

/** What the scenario saw of the world so far. */
export interface World {
  /** Workers that asked for their lease while another held it, as `<run> <step>`. */
  readonly contended: ReadonlyArray<string>;
  /** Each request for a lease: who asked which controller, and whether another worker held it then. */
  readonly asked: ReadonlyArray<{
    readonly worker: string;
    readonly controller: number;
    readonly held: boolean;
    readonly at: number;
  }>;
  /** Each lease granted, as who asked which controller. */
  readonly granted: ReadonlyArray<{ readonly worker: string; readonly controller: number }>;
}

/** A worker of a job, which runs on whether or not the controller that started it lives. */
interface Proc {
  readonly id: string;
  readonly spec: Extract<Job, { _tag: "Step" }>;
  /** The key of the result it makes, for a step that may take another run's result (Rows `reusable`). */
  readonly key: string | null;
  readonly where: "local" | "agent";
  readonly pool: Pool;
  /** Its result is journaled before the controller answers it (Jobs `keepsResult`). */
  readonly keepsResult: boolean;
  readonly leased: boolean;
  readonly incarnation: number;
  readonly startedAt: number;
  ended: boolean;
  readonly result: Deferred.Deferred<JobResult>;
  fiber: Fiber.Fiber<void> | undefined;
  /** The project whose lease it holds. */
  holds: string | undefined;
}

interface Incarnation {
  readonly n: number;
  readonly scope: Scope.Closeable;
  dead: boolean;
  /** It started: what workers report reaches it. */
  ready: boolean;
  /** Completes when it died. */
  readonly died: Deferred.Deferred<void>;
  /** Completes when systemd began to stop it (Faults `stopWhilePublishing`). */
  readonly stopping: Deferred.Deferred<void>;
  /** Its worker server, which workers call through (WorkerServer `handlers`). */
  readonly workers: Deferred.Deferred<RpcClient.RpcClient<RpcGroup.Rpcs<typeof WorkerRpcs>>>;
  /** What its worker server knows of each worker it started or adopted (Jobs `authorize`). */
  readonly entries: Map<string, ActiveJob>;
  /** Completes once it started and its Leases restored what the one before held. */
  readonly leases: Deferred.Deferred<Leases.Leases["Service"]>;
  /** Completes once its agents connected again and the workers it doesn't know stopped. */
  readonly agentsBack: Deferred.Deferred<void>;
  /** Its client, which the worker RPC writes through. */
  readonly sql: Deferred.Deferred<SqlClient.SqlClient>;
  /** The workers it started or adopted, whose calls it takes (WorkerServer `authorize`). */
  readonly known: Set<string>;
  /** The workers it adopted from the controllers before. */
  readonly adopted: Set<string>;
  /** Adopted workers a step reattached, or that it abandoned. */
  readonly reattached: Set<string>;
}

/** A run the scenario starts with, planned and running, as `drive` inserts `app-2`. */
export interface RunSpec {
  readonly id: string;
  readonly event: Domain.Event;
  readonly steps: ReadonlyArray<PlannedStep>;
  /** What its plan holds besides its steps, such as the derivations it evaluated. */
  readonly plan?: Partial<PlanSpec>;
}

export interface Scenario {
  readonly runs: ReadonlyArray<RunSpec>;
  readonly faults?: Faults;
  /** How long a step's worker runs, in ms; 20 by default. */
  readonly duration?: (step: string) => number;
  /** What a step's worker waits for as well before it ends, such as another worker's request. */
  readonly until?: (step: string, world: World) => boolean;
  /** The outputs a step's worker passes with. */
  readonly outputs?: (step: string) => Readonly<Record<string, string>> | undefined;
  /** Whether the `n`th worker of a step fails, none by default. */
  readonly fails?: (step: string, n: number) => boolean;
  /**
   * The store path a leased step's worker publishes once it holds the lease, as a task does the artifacts it
   * deploys (WorkerServer `cachePublish`).
   */
  readonly publishes?: (step: string) => string | undefined;
  /** How long a publish's command runs, in ms; 20 by default. */
  readonly publishing?: number;
  /**
   * When agents connect again to the next controller: so many ms after it started, 50 by default, or once
   * the world says so. It stops the workers they still run that it doesn't know, and gives them work only
   * once those stopped (Agents `connect`).
   */
  readonly reconnect?: number | ((world: World) => boolean);
  /** Agents connected besides srv-2's own slots, such as m1 for aarch64-darwin. */
  readonly agents?: ReadonlyArray<AgentUsage>;
  /** How long the runs have to end once nothing kills the controller any more; 10 s by default. */
  readonly patience?: number;
  /** srv-2's task slots, 1 by default. */
  readonly tasks?: number;
  /** Runs beside the first controller once it started, such as a cancel through its Runs. */
  readonly meanwhile?: Effect.Effect<void, never, Workflow.Runs | RunsCore | SqlClient.SqlClient>;
  /** Runs beside the second controller once it started, as `meanwhile` does beside the first. */
  readonly restarted?: Effect.Effect<void, never, Workflow.Runs | RunsCore | SqlClient.SqlClient>;
  /** Called once the runs are in the database, as the first controller starts. */
  readonly onStart?: () => void;
  /**
   * A database file and the client the controller reaches it through, such as the controller's own, for a
   * scenario without faults: nothing kills that controller or sees its statements.
   */
  readonly database?: {
    readonly file: string;
    readonly client: Layer.Layer<SqlClient.SqlClient>;
  };
}

export interface Outcome {
  readonly violations: ReadonlyArray<Violation>;
  /** How many controllers ran. */
  readonly controllers: number;
  /** Every statement the controllers ran, in order. */
  readonly statements: ReadonlyArray<string>;
  /** The statement after or before which each controller that died died, with its number. */
  readonly killed: ReadonlyArray<string>;
  /** Each run's status at the end. */
  readonly runs: ReadonlyMap<string, string>;
  /** Why each run that didn't pass ended as it did, such as a cancel's reason. */
  readonly errors: ReadonlyMap<string, string | null>;
  /** Each step's status at the end, by `<run> <step>`. */
  readonly steps: ReadonlyMap<string, string>;
  /** The workers that started, as `<run> <step>`, in order. */
  readonly started: ReadonlyArray<string>;
  /** Workers that asked for their lease while another held it, as `<run> <step>`. */
  readonly contended: ReadonlyArray<string>;
  /** Each request for a lease (World `asked`). */
  readonly asked: World["asked"];
  /** Jobs left in the journal at the end. */
  readonly journal: number;
  /** Each path a publish put in the binary cache, with the controller whose command did. */
  readonly published: ReadonlyArray<{ readonly path: string; readonly controller: number }>;
}

export const sha = "5".repeat(40);

/** A store path whose name is `name`, as a worker's output would be. */
export const storePath = (name: string) =>
  `/nix/store/${name
    .replace(/[^a-z0-9]/g, "")
    .padEnd(32, "0")
    .slice(0, 32)}-${name}`;

/** A reusable task whose key is `keyBase`, run on `platform` (this host's by default). */
export const task = (
  name: string,
  options: {
    readonly keyBase?: string;
    readonly needs?: ReadonlyArray<string>;
    readonly platform?: string;
    readonly outputs?: ReadonlyArray<string>;
    readonly lease?: boolean;
    readonly neverReuse?: boolean;
  } = {},
): PlannedStep => ({
  ...fields,
  name,
  kind: "task",
  needs: [...(options.needs ?? [])],
  neverReuse: options.neverReuse === true,
  detail: name,
  task: {
    shell: null,
    keyBase: options.keyBase ?? name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [...(options.outputs ?? [])],
    secrets: [],
    platform: options.platform ?? null,
    offload: false,
    ...(options.lease === true ? { lease: true } : {}),
  },
});

/** A setup of the dependencies `deps` that the tasks that need it start from. */
export const setup = (name: string): PlannedStep => ({
  ...fields,
  name,
  kind: "setup",
  needs: [],
  target: false,
  detail: name,
  setup: { deps: "deps", platform: null },
});

/** m1's agent, which takes every pool's aarch64-darwin jobs. */
export const m1: AgentUsage = {
  name: "m1",
  platform: "aarch64-darwin",
  slots: 4,
  running: 0,
  connected: true,
  graced: false,
  switching: false,
  build: "b",
  compatibility,
  current: true,
  evaluator: false,
  evaluates: false,
  portableOnly: false,
  pools: ["default-branch", "trusted", "pr"],
  deploys: null,
  free: 4,
  builds: 0,
  freeBuilds: 0,
  memory: null,
  each: null,
  room: null,
  host: "m1",
  live: false,
  first: false,
  stale: false,
  refusing: null,
  refusingBuilds: null,
  leftAt: null,
};

const terminalRun = new Set(["passed", "failed", "cancelled", "errored"]);

/** A statement of a controller that died, which reaches nothing. */
class Dead extends Error {}

export const simulate = (scenario: Scenario) =>
  Effect.gen(function* () {
    const db = new DatabaseSync(scenario.database?.file ?? ":memory:");
    const stateDir = mkdtempSync(join(tmpdir(), "calder-faults-"));

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        db.close();
        rmSync(stateDir, { recursive: true, force: true });
      }),
    );

    /** Runs what lives in the world rather than in a controller, such as workers, until the scenario ends. */
    const world = yield* FiberSet.makeRuntime();
    const faults = scenario.faults ?? {};
    const violations: Array<Violation> = [];
    const statements: Array<string> = [];
    const occurrences = new Map<string, number>();
    const killed: Array<string> = [];
    const started: Array<string> = [];
    const contended: Array<string> = [];
    const asked: Array<World["asked"][number]> = [];
    const granted: Array<World["granted"][number]> = [];
    const published: Array<Outcome["published"][number]> = [];
    const procs = new Map<string, Proc>();
    let current: Incarnation | undefined;
    /** Completes once the next controller is up. */
    let upNext = Deferred.makeUnsafe<Incarnation>();

    const violate = (invariant: Violation["invariant"], detail: string) =>
      void violations.push({ invariant, detail });

    const all = (text: string, params: ReadonlyArray<unknown> = []) =>
      db.prepare(text).all(...(params as ReadonlyArray<SQLInputValue>)) as Array<
        Record<string, unknown>
      >;

    const live = () => [...procs.values()].filter((p) => !p.ended);
    const label = (p: Proc) => `${p.spec.run.id} ${p.spec.step}`;

    const whose = (p: Proc, now: number) =>
      `${label(p)} on ${p.where === "agent" ? "an agent" : "this host"}${p.incarnation < now ? ", started by the controller before" : ""}`;

    // ------------------------------------------------------------------------------- invariants

    /** Every output a passed result or step names has a root, so the nightly collection keeps it. */
    const checkPinned = (when: string) => {
      const named = [
        ...all("select outputs from results where status = 'passed'"),
        ...all("select outputs from steps where status in ('passed', 'reused')"),
      ].flatMap((r) => Object.values(JSON.parse((r.outputs as string | null) ?? "{}") as object));

      for (const path of named as Array<string>) {
        let target: string | undefined;

        try {
          target = readlinkSync(join(stateDir, "gcroots", basename(path)));
        } catch {
          target = undefined;
        }

        if (target !== path) violate("unpinned", `${when}: ${path} has no root`);
      }
    };

    // ------------------------------------------------------------------------------- the database

    yield* Effect.gen(function* () {
      const plain = yield* clientOf(db);
      yield* Migrator.make({})({
        loader: Migrator.fromRecord(migrations),
        table: "calder_migrations",
      }).pipe(Effect.provideService(SqlClient.SqlClient, plain), Effect.orDie);
    }).pipe(Effect.provide(Reactivity.layer));

    const refused = Effect.die(new Dead());

    /** Dies at once: what the process had in flight is gone, and SQLite rolls back its open transaction. */
    const kill = (incarnation: Incarnation, n: number, text: string) => {
      if (incarnation.dead) return;
      incarnation.dead = true;

      if (db.isTransaction) db.exec("ROLLBACK");
      killed.push(`${n}: ${text.replace(/\s+/g, " ").slice(0, 80)}`);
      checkPinned(`after the controller died at statement ${n}`);
      Deferred.doneUnsafe(incarnation.died, Effect.void);
      // Its fibers are interrupted in the background; every statement they still try fails.
      world(Scope.close(incarnation.scope, Exit.void));
    };

    /** Stops it as systemd does (Faults `stopWhilePublishing`): it answers a while longer, then dies. */
    const stopBySystemd = (incarnation: Incarnation, answering: number) => {
      if (Deferred.isDoneUnsafe(incarnation.stopping)) return;
      Deferred.doneUnsafe(incarnation.stopping, Effect.void);

      world(
        Effect.sleep(answering).pipe(
          Effect.andThen(
            Effect.sync(() =>
              kill(incarnation, statements.length, "stopped by systemd while it published"),
            ),
          ),
        ),
      );
    };

    const statement =
      (incarnation: Incarnation) =>
      (text: string, run: Effect.Effect<Found, unknown>): Effect.Effect<Found> =>
        Effect.suspend(() => {
          if (incarnation.dead)
            // The process is gone: nothing it would still write reaches the database.
            return /^\s*rollback/i.test(text) ? Effect.succeed([]) : refused;

          statements.push(text);
          const n = statements.length;
          const seen = (occurrences.get(text) ?? 0) + 1;
          occurrences.set(text, seen);
          const when = faults.kill?.({ n, sql: text, seen }, { contended, asked, granted });

          if (when === "before") {
            kill(incarnation, n, text);

            return refused;
          }

          const slow = faults.slow?.(text) ?? 0;

          return Effect.andThen(
            slow > 0 ? Effect.sleep(slow) : Effect.void,
            Effect.suspend(() => (incarnation.dead ? refused : run.pipe(Effect.orDie))).pipe(
              Effect.tap(() => {
                if (when !== "after") return Effect.void;
                kill(incarnation, n, text);

                return refused;
              }),
            ),
          );
        });

    // ------------------------------------------------------------------------------- workers

    const end = (proc: Proc, result: JobResult) => {
      if (proc.ended) return;
      proc.ended = true;
      proc.holds = undefined;
      Deferred.doneUnsafe(proc.result, Effect.succeed(result));
    };

    const stop = (proc: Proc, why: string) => {
      if (proc.ended) return;

      if (proc.fiber !== undefined) world(Fiber.interrupt(proc.fiber));
      end(proc, { _tag: "Died", message: why });
    };

    /** A worker a restart stopped, whose work is gone. */
    const lose = (proc: Proc, incarnation: Incarnation, why: string) => {
      violate("lost", `${whose(proc, incarnation.n)}: ${why}`);
      stop(proc, why);
    };

    /** The controller that is up, once it is: a worker whose controller died asks the next one. */
    const reachable: Effect.Effect<Incarnation> = Effect.suspend(() =>
      current !== undefined && !current.dead && current.ready
        ? Effect.succeed(current)
        : Deferred.await(upNext).pipe(Effect.andThen(reachable)),
    );

    /**
     * The deploy lease a leased step's worker asks for as it starts (WorkerServer `fleetAcquire`), of whichever
     * controller is up: one that dies while it asks is asked again, as a worker retries its calls. A
     * controller that neither started nor adopted the worker refuses it, and the worker gives up.
     */
    const acquire = (proc: Proc): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const controller = yield* reachable;

        if (!controller.known.has(proc.id)) {
          lose(proc, controller, "the controller it asked for its lease doesn't know it");

          return false;
        }

        const leases = yield* Deferred.await(controller.leases);
        const sql = yield* Deferred.await(controller.sql);
        const project = proc.spec.run.project;
        asked.push({
          worker: label(proc),
          controller: controller.n,
          held: live().some((other) => other !== proc && other.holds === project),
          at: Date.now(),
        });
        const holder = leases.holder(project);

        const waits =
          holder === undefined || holder.job === proc.id
            ? null
            : `the deploy lease, which #${holder.run} ${holder.step} holds`;

        // Its step says what it waits for while another holds the lease.
        const reason = (text: string | null) =>
          sql`update steps set waiting = ${text} where run_id = ${proc.spec.run.id} and name = ${proc.spec.step}`.pipe(
            Effect.orDie,
          );

        const ask = Effect.gen(function* () {
          if (waits !== null) {
            contended.push(label(proc));
            yield* reason(waits);
          }

          const granted = yield* leases.acquire(project, {
            job: proc.id,
            run: proc.spec.run.number,
            step: proc.spec.step,
          });

          if (waits !== null) yield* reason(null);

          // What it deploys, which the next controller's Leases gives the job of the worker it adopts.
          if (granted._tag === "Held") {
            const entry = controller.entries.get(proc.id)!;
            entry.lease = { project, app: project, targets: null };
            yield* leases.keep(project, proc.id, entry.lease);
          }

          return granted._tag === "Held";
        });

        const grant = yield* Effect.raceFirst(
          ask,
          Deferred.await(controller.died).pipe(Effect.as(undefined)),
        ).pipe(Effect.catchDefect(() => Effect.undefined));

        if (grant === undefined) return yield* acquire(proc);

        if (!grant) return false;

        for (const other of live())
          if (other !== proc && other.holds === project)
            violate(
              "lease",
              `${label(proc)} got ${project}'s lease while ${whose(other, controller.n)} held it`,
            );
        proc.holds = project;
        granted.push({ worker: label(proc), controller: controller.n });
        // The job's scope ends with the worker and releases the lease where it was granted (Jobs `run`);
        // a controller that dies before restores the holder only if it adopts the worker (Leases.ts).
        world(
          Deferred.await(proc.result).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                controller.dead ? Effect.void : leases.release(project, proc.id),
              ),
            ),
          ),
        );

        return true;
      });

    /**
     * What ran to its end and was told its result arrived, of the jobs that keep their results (Jobs
     * `keepsResult`), by `<run> <step> <shard>`.
     */
    const reported = new Set<string>();
    const which = (spec: Proc["spec"]) => `${label({ spec } as Proc)} ${spec.shard?.index ?? 0}`;

    /**
     * The worker reports its result to the controller that is up, which takes it only from a worker it
     * started or adopted, and journals it first (WorkerServer `finish`); until one is up and answers, the
     * worker runs on and retries.
     */
    const report = (proc: Proc, result: JobResult): Effect.Effect<void> =>
      Effect.gen(function* () {
        const controller = yield* reachable;

        if (!controller.known.has(proc.id))
          return lose(proc, controller, "the controller it reported its result to doesn't know it");

        if (proc.keepsResult) {
          const sql = yield* Deferred.await(controller.sql);

          const answered = yield* Effect.raceFirst(
            sql`update jobs set result = ${JSON.stringify(result)} where id = ${proc.id}`.pipe(
              Effect.as(true),
            ),
            Deferred.await(controller.died).pipe(Effect.as(false)),
          ).pipe(Effect.catchCause(() => Effect.succeed(false)));

          if (!answered) return yield* report(proc, result);
        }

        // A job that keeps its result never runs again once it passed; others may, and a failed one runs
        // again on a retry.
        if (proc.keepsResult && result._tag === "Passed") reported.add(which(proc.spec));
        end(proc, result);
      });

    /**
     * The worker publishes `path` through the worker server of the controller that is up (WorkerServer
     * `cachePublish`) and, as `reconnecting` does, asks again, of the next controller once this one is gone,
     * when the call ends interrupted or its controller dies before it answers. Returns why the publish failed,
     * or null once it published.
     */
    const publish = (proc: Proc, path: string): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        const controller = yield* reachable;

        if (!controller.known.has(proc.id)) {
          lose(proc, controller, "the controller it asked to publish doesn't know it");

          return "lost";
        }

        const client = yield* Deferred.await(controller.workers);

        const exit = yield* Effect.raceFirst(
          Effect.exit(client.cachePublish({ job: proc.id, token: "", path, artifact: "BUNDLE" })),
          Deferred.await(controller.died).pipe(Effect.as(undefined)),
        );

        if (exit === undefined || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)))
          return yield* Effect.sleep(5).pipe(Effect.andThen(publish(proc, path)));

        return Exit.isSuccess(exit) ? null : Cause.pretty(exit.cause).split("\n")[0]!;
      });

    const spawn = (
      incarnation: Incarnation,
      spec: Extract<Job, { _tag: "Step" }>,
      options: {
        readonly id: string;
        readonly where: Proc["where"];
        readonly pool: Pool;
        readonly keepsResult: boolean;
      },
    ) => {
      const row = all("select spec from steps where run_id = ? and name = ?", [
        spec.run.id,
        spec.step,
      ])[0];

      const planned = JSON.parse((row?.spec as string | undefined) ?? "{}") as PlannedStep;

      const key =
        planned.task !== null && Rows.reusable(planned, "all")
          ? taskKey(planned.task.keyBase, {}, spec.shard)
          : null;

      const proc: Proc = {
        spec,
        key,
        ...options,
        leased: Rows.leased(planned.task),
        incarnation: incarnation.n,
        startedAt: Date.now(),
        ended: false,
        result: Deferred.makeUnsafe<JobResult>(),
        fiber: undefined,
        holds: undefined,
      };

      for (const other of live()) {
        const same =
          (key !== null && other.key === key) ||
          (other.spec.run.id === spec.run.id &&
            other.spec.step === spec.step &&
            (other.spec.shard?.index ?? null) === (spec.shard?.index ?? null));

        if (same)
          violate("twice", `${label(proc)} started while ${whose(other, incarnation.n)} still ran`);
      }

      if (reported.has(which(spec)))
        violate("redone", `${label(proc)} started again after its worker's result arrived`);

      started.push(label(proc));
      procs.set(proc.id, proc);
      incarnation.known.add(proc.id);
      incarnation.entries.set(proc.id, { id: proc.id, spec, lease: undefined } as ActiveJob);
      const outputs = scenario.outputs?.(spec.step) ?? {};
      const publishes = proc.leased ? scenario.publishes?.(spec.step) : undefined;

      proc.fiber = world(
        Effect.gen(function* () {
          if (proc.leased && !(yield* acquire(proc)))
            return end(proc, {
              _tag: "Failed",
              tag: "Replaced",
              message: "a newer run deploys",
              error: null,
              key: null,
            });

          const failed = publishes === undefined ? null : yield* publish(proc, publishes);

          if (failed !== null) return yield* report(proc, { _tag: "Died", message: failed });

          yield* Effect.sleep(scenario.duration?.(spec.step) ?? 20);

          if (scenario.until !== undefined)
            yield* Effect.sync(() =>
              scenario.until!(spec.step, { contended, asked, granted }),
            ).pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("5 millis") }));

          const n = started.filter((s) => s === label(proc)).length;

          yield* report(
            proc,
            scenario.fails?.(spec.step, n) === true
              ? { _tag: "Failed", tag: "Exit", message: "it failed", error: null, key: null }
              : { _tag: "Passed", value: null, outputs: { ...outputs }, key: null },
          );
        }),
      );

      return proc;
    };

    /**
     * The jobs journal as Jobs.ts keeps it, written through the controller's client: a job that may outlive
     * the controller is journaled as it starts, an agent's placed before its agent hears of it, and
     * dropped once it ends while the controller lives.
     */
    const journal = (
      incarnation: Incarnation,
      statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>,
    ) =>
      Deferred.await(incarnation.sql).pipe(
        Effect.flatMap((sql) => statement(sql)),
        Effect.orDie,
        Effect.asVoid,
      );

    let jobIds = 0;

    const jobsOf = (incarnation: Incarnation): Jobs["Service"] => {
      // What the controller before journaled (Jobs.ts adoption): a local worker in the journal, an agent's
      // that an agent took, and any whose worker reported its result are adopted. The unit sweep stops the
      // other local workers at once. Agents connect again a little later and report the workers this
      // controller doesn't know, which it stops, and it gives them work only once those stopped (Agents
      // `connect`).
      const journaled = new Map(
        all("select id, remote, placed, result, keeps from jobs").map((r) => [
          r.id as string,
          {
            remote: r.remote === 1,
            placement: r.placed === null ? null : (JSON.parse(r.placed as string) as Placement),
            finished: r.result !== null,
            keepsResult: r.keeps === 1,
          },
        ]),
      );

      const adoptable = (proc: Proc) => {
        const row = journaled.get(proc.id);

        return row !== undefined && (row.finished || !row.remote || row.placement !== null);
      };

      for (const proc of live())
        if (proc.where === "local" && !adoptable(proc))
          lose(proc, incarnation, "the controller stopped its unit");

      const reconnect = scenario.reconnect ?? 50;

      if (incarnation.n > 1)
        world(
          (typeof reconnect === "number"
            ? Effect.sleep(reconnect)
            : Effect.sync(() => reconnect({ contended, asked, granted })).pipe(
                Effect.repeat({ until: (now) => now, schedule: Schedule.spaced("5 millis") }),
                Effect.timeout(scenario.patience ?? 10_000),
                Effect.ignore,
              )
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (incarnation.dead) return;

                for (const proc of live())
                  if (
                    proc.where === "agent" &&
                    proc.incarnation < incarnation.n &&
                    !incarnation.known.has(proc.id)
                  )
                    lose(proc, incarnation, "its agent reconnected and was told to stop it");

                Deferred.doneUnsafe(incarnation.agentsBack, Effect.void);
              }),
            ),
          ),
        );

      // Adopted workers keep an entry, and Leases a holder, until they end (Jobs.ts adoption).
      const adopted = new Map(
        [...procs.values()]
          .filter(
            (p) =>
              p.incarnation < incarnation.n &&
              adoptable(p) &&
              (!p.ended || journaled.get(p.id)!.finished),
          )
          .map((p) => {
            incarnation.known.add(p.id);
            incarnation.adopted.add(p.id);
            const scope = Scope.makeUnsafe();
            world(Deferred.await(p.result).pipe(Effect.andThen(Scope.close(scope, Exit.void))));
            // Its job from the journal, which Leases gives the lease its worker holds.
            const entry = { id: p.id, spec: p.spec, lease: undefined, scope } as ActiveJob;
            incarnation.entries.set(p.id, entry);

            return [
              p.id,
              {
                proc: p,
                placement: journaled.get(p.id)!.placement,
                finished: journaled.get(p.id)!.finished,
                keepsResult: journaled.get(p.id)!.keepsResult,
                entry,
                released: Deferred.makeUnsafe<void>(),
              },
            ] as const;
          }),
      );

      // The rest have no worker any more.
      for (const id of journaled.keys())
        if (!adopted.has(id)) all("delete from jobs where id = ?", [id]);

      const usage = { cpuSeconds: null, memoryPeakBytes: null };

      /**
       * A controller that ends its job while it lives drops it from the journal, unless its worker reported
       * its result, which its step's outcome drops (Jobs `cleanup`, Rows `forgetJobs`).
       */
      const ended = (id: string) =>
        Effect.suspend(() =>
          incarnation.dead
            ? Effect.void
            : journal(
                incarnation,
                (sql) => sql`delete from jobs where id = ${id} and result is null`,
              ),
        );

      const outlive = <A>(proc: Proc, effect: Effect.Effect<A>, persisted: boolean) =>
        effect.pipe(
          Effect.onInterrupt(() =>
            // A controller that died leaves its workers running; one that lives stops them, as a cancel does.
            Effect.sync(() => incarnation.dead || stop(proc, "stopped")),
          ),
          Effect.ensuring(persisted ? ended(proc.id) : Effect.void),
        );

      return {
        run: (job, options) =>
          Effect.gen(function* () {
            if (incarnation.dead) return yield* refused;

            if (job._tag !== "Step" || job.evaluate !== undefined)
              return yield* Effect.die(new Error(`faults.ts runs no ${job._tag} jobs`));

            const where =
              options.agent === true ||
              (options.platform !== undefined &&
                options.platform !== null &&
                options.platform !== "x86_64-linux")
                ? ("agent" as const)
                : ("local" as const);

            const id = `job-${++jobIds}`;
            const persisted = options.adoptable === true;

            if (persisted)
              yield* journal(
                incarnation,
                (
                  sql,
                ) => sql`insert into jobs (id, token_hash, pool, spec, created_at, remote, keeps)
                values (${id}, 'hash', ${options.pool}, ${JSON.stringify({ _tag: "Step", run: { id: job.run.id }, step: job.step, shard: job.shard })},
                  ${Date.now()}, ${where === "agent" ? 1 : 0}, ${options.keepsResult === true ? 1 : 0})`,
              );

            // A local job's start is recorded before its worker starts; an agent's once the agent took it,
            // and was journaled with it.
            if (where === "agent") {
              yield* Deferred.await(incarnation.agentsBack);

              if (persisted)
                yield* journal(incarnation, (sql) => {
                  const placement: Placement = {
                    agent: "m1",
                    at: Date.now(),
                    deploy: false,
                    build: false,
                    background: false,
                    evaluation: false,
                    reserves: 0,
                  };

                  return sql`update jobs set placed = ${JSON.stringify(placement)} where id = ${id}`;
                });
            } else yield* options.onStart ?? Effect.void;

            const proc = spawn(incarnation, job, {
              id,
              where,
              pool: options.pool,
              keepsResult: persisted && options.keepsResult === true,
            });

            const result = yield* outlive(
              proc,
              Effect.andThen(
                where === "agent" ? (options.onStart ?? Effect.void) : Effect.void,
                options.uninterruptible === true
                  ? Effect.uninterruptible(Deferred.await(proc.result))
                  : Deferred.await(proc.result),
              ),
              persisted,
            );

            return { result, usage, id: proc.id };
          }),
        // Also those that ended since, whose result waits for their step (Jobs.ts adoption).
        adopted: () =>
          [...adopted.values()]
            .filter(({ proc }) => !incarnation.reattached.has(proc.id))
            .map(({ proc, placement, finished, keepsResult }): Adopted => ({
              id: proc.id,
              spec: proc.spec,
              pool: proc.pool,
              startedAt: proc.startedAt,
              placement,
              finished,
              keepsResult,
              reserved: null,
            })),
        reattach: (id) =>
          Effect.gen(function* () {
            const proc = procs.get(id)!;
            incarnation.reattached.add(id);

            // One whose worker reported before the restart has its result in the journal (Jobs `reattach`).
            const [row] = adopted.get(id)!.finished
              ? all("select result from jobs where id = ?", [id])
              : [];

            const result =
              row === undefined
                ? yield* outlive(proc, Deferred.await(proc.result), true)
                : (JSON.parse(row.result as string) as JobResult);

            return { result, usage, id };
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() => Deferred.succeed(adopted.get(id)!.released, undefined)),
            ),
          ),
        settled: (id) => Deferred.await(procs.get(id)!.result).pipe(Effect.asVoid),
        released: (id) => Deferred.await(adopted.get(id)!.released),
        // Stops the worker: one that keeps its result, such as a deploy, is cut off in what it did.
        abandon: (id) =>
          Effect.sync(() => {
            const proc = adopted.get(id)?.proc;

            if (proc === undefined || incarnation.reattached.has(id)) return;
            incarnation.reattached.add(id);
            Deferred.doneUnsafe(adopted.get(id)!.released, Effect.void);

            if (proc.keepsResult) lose(proc, incarnation, "the controller abandoned it");
            else stop(proc, "abandoned");
          }),
        // The worker server takes calls only of the workers this controller started or adopted.
        authorize: (id) => {
          const entry = incarnation.entries.get(id);

          return entry === undefined
            ? Effect.fail(Unauthorized.make({ reason: `${id} is no job of this controller` }))
            : Effect.succeed(entry);
        },
        // Only Leases asks, for the holders of adopted workers.
        get: (id) => adopted.get(id)?.entry as unknown as ActiveJob | undefined,
        active: () => [],
      };
    };

    // ------------------------------------------------------------------------------- one controller

    const project: Project = {
      name: "app",
      repo: "schnau/app",
      defaultBranch: "main",
      targets: null,
      secrets: {},
    };

    const controller = (incarnation: Incarnation) => {
      const alive = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.suspend(() => (incarnation.dead ? refused : effect));

      const settings = config({
        stateDir,
        jobs: {
          mode: "process",
          slots: { plans: 1, builds: 1, tasks: scenario.tasks ?? 1, actions: 1 },
        },
        cache: {
          url: "http://cache.test",
          publish: scenario.publishes === undefined ? null : ["nix-cache-publish"],
        },
      });

      /**
       * The binary cache's publish command (Cache `publish`), which runs `publishing` ms. One that runs as
       * systemd begins to stop the controller dies of the SIGTERM it sends the whole cgroup; one the stopping
       * controller starts after that runs on, as nothing signals it again.
       */
      const publishCommand = (path: string) => {
        const answering = faults.stopWhilePublishing?.answering;

        if (answering !== undefined && incarnation.n === 1)
          world(
            Effect.sleep(5).pipe(
              Effect.andThen(Effect.sync(() => stopBySystemd(incarnation, answering))),
            ),
          );

        const runs = scenario.publishing ?? 20;

        const finishes = Effect.sync(() => {
          published.push({ path, controller: incarnation.n });

          return 0;
        });

        return (
          Deferred.isDoneUnsafe(incarnation.stopping)
            ? Effect.andThen(Effect.sleep(runs), finishes)
            : Deferred.await(incarnation.stopping).pipe(
                Effect.as(143),
                Effect.timeoutOrElse({ duration: runs, orElse: () => finishes }),
              )
        ).pipe(Effect.map(ChildProcessSpawner.ExitCode));
      };

      // The store: roots are links in the state directory, as `nix-store --add-root` makes them.
      const spawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
        ChildProcessSpawner.make((command) => {
          if (incarnation.dead) return refused;

          const publishing =
            ChildProcess.isStandardCommand(command) && command.command === "nix-cache-publish";

          if (
            !ChildProcess.isStandardCommand(command) ||
            (command.command !== "nix-store" && !publishing)
          )
            return Effect.fail(
              PlatformError.systemError({ _tag: "NotFound", module: "test", method: "spawn" }),
            );

          const at = command.args.indexOf("--add-root");

          if (!publishing && at >= 0) {
            const link = command.args[at + 1]!;
            mkdirSync(dirname(link), { recursive: true });
            rmSync(link, { force: true });
            symlinkSync(command.args.at(-1)!, link);
          }

          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: publishing
                ? publishCommand(command.args.at(-1)!)
                : Effect.succeed(ChildProcessSpawner.ExitCode(at >= 0 ? 0 : 1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          );
        }),
      );

      // The binary cache serves what a publish put there.
      const binaryCache = Cache.layer.pipe(
        Layer.provide(settings),
        Layer.provide(spawner),
        Layer.provide(
          Layer.succeed(HttpClient.HttpClient)(
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(null, {
                    status: published.some((p) =>
                      request.url.endsWith(`/${Cache.hashOf(p.path)}.narinfo`),
                    )
                      ? 200
                      : 404,
                  }),
                ),
              ),
            ),
          ),
        ),
      );

      const services = Layer.mergeAll(
        settings,
        // A controller that dies logs every step it was in as crashed.
        Layer.succeed(References.MinimumLogLevel)("None"),
        Layer.succeed(InfrastructureRetries)(["5 millis", "5 millis"]),
        Layer.succeed(SpillEvery)("10 millis"),
        Layer.succeed(RouseAfterStart)("0 millis"),
        Layer.succeed(Workflow.GiteaPatience)({ within: "50 millis", again: "20 millis" }),
        // Logs nobody follows: Live keeps each step's lines with timers that would outlive the scenario.
        Layer.succeed(Live)({
          publish: () => Effect.void,
          seq: () => 0,
          since: 0,
          changes: Stream.empty,
          append: () => undefined,
          finish: () => undefined,
          finished: () => false,
          lines: () => [],
          follow: () => Stream.empty,
          running: () => false,
          excerpt: () => "",
        }),
        Layer.succeed(Agents)({
          ...makeAgents(null),
          usage: () => [...(scenario.agents ?? [])],
          evaluating: () => Effect.succeed(false),
          rouse: () => Effect.void,
        }),
        binaryCache,
        Layer.succeed(Comments)({ note: unused, touch: () => Effect.void }),
        spawner,
        Layer.succeed(Projects)({
          get: () => project,
          all: () => [project],
          byRepo: () => Effect.succeed(project),
          moved: unused,
        }),
        Layer.succeed(Mirror)({
          path: () => "/mirror",
          fetch: () => Effect.void,
          hasPipeline: () => Effect.succeed(true),
          mergeBase: unused,
          branches: () => Effect.succeed(null),
          ref: unused,
          join: unused,
          pipelineTree: () => Effect.succeed("tree"),
          commit: (_project, commit) =>
            Effect.succeed({
              sha: commit,
              title: "title",
              author: "hauke",
              changeId: null,
              timestamp: 2,
              tree: "tree",
              parents: [],
            }),
          between: unused,
          contains: () => Effect.succeed(true),
          pipelineDir: () => Effect.succeed("/calder"),
          flake: () => "git+file:///mirror",
          byUrl: () => ({}),
          train: unused,
          merge: unused,
          conflicts: unused,
          trainOf: unused,
          push: unused,
        }),
        Layer.succeed(Telemetry)({
          exportSpan: () => Effect.void,
          log: () => Effect.void,
          gauge: () => Effect.void,
          histogram: () => Effect.void,
          span: (_parent, _name, _attributes, effect) => effect,
          logs: unused,
          trace: unused,
        }),
        forge.gitea({
          status: (_repo, _sha, status) =>
            alive(
              Effect.suspend(() => {
                const delay = faults.gitea?.(status.context, status.state) ?? 0;

                return delay === "never" ? Effect.never : Effect.sleep(delay);
              }),
            ),
          head: () =>
            alive(
              Effect.suspend(() => {
                const answer = faults.head?.(incarnation.n);

                return answer === "fails"
                  ? Effect.die(new Error("Gitea is down"))
                  : answer === "never"
                    ? Effect.never
                    : Effect.as(Effect.sleep(answer ?? 0), sha);
              }),
            ),
          comment: unused,
          repos: unused,
          hasFile: unused,
          repo: unused,
          pull: (_repo, number) =>
            Effect.succeed({
              number,
              title: "title",
              state: "open",
              base: "main",
              head: "feature",
              sha: "head",
              fork: false,
              offered: true,
              draft: false,
            }),
          mergePull: unused,
          openPulls: unused,
          closedPulls: unused,
        }),
      );

      const sql =
        scenario.database?.client ??
        Layer.effect(SqlClient.SqlClient)(
          clientOf(db, {
            around: statement(incarnation),
            // Other fibers run between the controller's statements, which run on its SQLite thread.
            yields: true,
          }),
        ).pipe(Layer.provide(Reactivity.layer));

      const leases = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* Deferred.succeed(incarnation.sql, yield* SqlClient.SqlClient);
          yield* Deferred.succeed(incarnation.leases, yield* Leases.Leases);
        }),
      ).pipe(Layer.provideMerge(Leases.layer));

      // Its worker server, which workers call through (WorkerServer `handlers`).
      const workers = Layer.effectDiscard(
        Effect.gen(function* () {
          Deferred.doneUnsafe(
            incarnation.workers,
            Effect.succeed(yield* RpcTest.makeClient(WorkerRpcs)),
          );
        }),
      ).pipe(Layer.provide(handlers), Layer.provide(Layer.succeed(Fleet)({} as Fleet["Service"])));

      return Layer.mergeAll(Workflow.layer, workers).pipe(
        Layer.provideMerge(layerCore),
        Layer.provideMerge(Statuses.layer),
        Layer.provideMerge(leases),
        Layer.provideMerge(
          Layer.mergeAll(services, noHosts, Layer.succeed(Jobs)(jobsOf(incarnation))),
        ),
        Layer.provideMerge(sql),
      );
    };

    // ------------------------------------------------------------------------------- the runs

    db.exec("BEGIN");

    for (const [i, run] of scenario.runs.entries()) {
      const trust =
        run.event._tag === "PullRequest" || run.event._tag === "Check" ? "pr" : "trusted";

      const pr = run.event._tag === "PullRequest" ? run.event.number : null;

      const plan = {
        version: 1,
        app: null,
        trust,
        reuse: "all",
        schedules: [],
        steps: run.steps,
        ...run.plan,
      };

      const number = Number(run.id.slice(run.id.lastIndexOf("-") + 1));

      all(
        `insert into runs (id, project, number, event, sha, branch, pr, commit_title, author, commit_time, trust, status,
          created_at, started_at, trace_id, span_id, fork, reuse, app, shells)
          values (?, 'app', ?, ?, ?, 'main', ?, 'title', 'hauke', 2, ?, 'running', ?, ?, 't', 's', 0, ?, ?, ?)`,
        [
          run.id,
          number,
          JSON.stringify(run.event),
          sha,
          pr,
          trust,
          10 + i,
          10 + i,
          plan.reuse,
          plan.app ?? null,
          JSON.stringify(Rows.shellsOf(plan)),
        ],
      );
      all("insert into run_plans (run_id, plan) values (?, ?)", [run.id, JSON.stringify(plan)]);

      for (const [position, s] of run.steps.entries())
        all(
          "insert into steps (run_id, name, kind, status, spec, position, span_id) values (?, ?, ?, 'pending', ?, ?, 's')",
          [run.id, s.name, s.kind, JSON.stringify(s), position],
        );
    }

    db.exec("COMMIT");

    const ids = scenario.runs.map((r) => r.id);

    /** Every run ended: its status is final and `finish` wrote when. */
    const ended = () =>
      all(
        `select status, finished_at from runs where id in (${ids.map(() => "?").join(", ")})`,
        ids,
      ).every((r) => terminalRun.has(r.status as string) && r.finished_at !== null);

    const patience = scenario.patience ?? 10_000;
    let incarnations = 0;
    const besides: Array<Fiber.Fiber<void>> = [];

    while (true) {
      incarnations++;

      const incarnation: Incarnation = {
        n: incarnations,
        scope: yield* Scope.make(),
        dead: false,
        ready: false,
        died: Deferred.makeUnsafe<void>(),
        stopping: Deferred.makeUnsafe<void>(),
        workers: Deferred.makeUnsafe(),
        entries: new Map(),
        leases: Deferred.makeUnsafe<Leases.Leases["Service"]>(),
        agentsBack: Deferred.makeUnsafe<void>(),
        sql: Deferred.makeUnsafe<SqlClient.SqlClient>(),
        known: new Set(),
        adopted: new Set(),
        reattached: new Set(),
      };

      // Closed as the scenario ends, also when it fails meanwhile.
      yield* Effect.addFinalizer(() => Scope.close(incarnation.scope, Exit.void));

      // The first controller finds its agents connected.
      if (incarnation.n === 1) {
        Deferred.doneUnsafe(incarnation.agentsBack, Effect.void);
        scenario.onStart?.();
      }

      current = incarnation;

      const up = yield* Layer.buildWithScope(controller(incarnation), incarnation.scope).pipe(
        Effect.exit,
      );

      // It may die while it starts, as it drives the unfinished runs.
      if (Exit.isFailure(up) && !incarnation.dead)
        return yield* Effect.die(
          new Error(`the controller failed to start: ${Cause.pretty(up.cause)}`),
        );

      if (!incarnation.dead) {
        incarnation.ready = true;
        Deferred.doneUnsafe(upNext, Effect.succeed(incarnation));
        upNext = Deferred.makeUnsafe<Incarnation>();
      }

      const beside = [scenario.meanwhile, scenario.restarted][incarnation.n - 1];

      if (Exit.isSuccess(up) && beside !== undefined)
        besides.push(
          yield* beside.pipe(Effect.provideContext(up.value), Effect.forkIn(incarnation.scope)),
        );

      const outcome = yield* Effect.raceFirst(
        Deferred.await(incarnation.died).pipe(Effect.as("died" as const)),
        Effect.sync(ended).pipe(
          // A second connection to a file reads it anew each time, which would show in what the
          // controller's event loop does.
          Effect.repeat({
            until: (done) => done,
            schedule: Schedule.spaced(scenario.database === undefined ? "5 millis" : "200 millis"),
          }),
          Effect.as("ended" as const),
          Effect.timeout(patience),
          Effect.orElseSucceed(() => "stuck" as const),
        ),
      );

      if (outcome === "died") continue;

      if (outcome === "stuck")
        for (const r of all("select id, status, finished_at from runs"))
          if (!terminalRun.has(r.status as string) || r.finished_at === null)
            violate("unended", `${r.id as string} is still ${r.status as string}`);

      break;
    }

    // What runs beside the runs ends too, unless its controller died.
    yield* Effect.forEach(besides, (beside) =>
      Fiber.await(beside).pipe(Effect.timeout(patience), Effect.ignore),
    );

    for (const id of current?.adopted ?? [])
      if (!current!.reattached.has(id))
        violate("swept", `${whose(procs.get(id)!, current!.n)}: no step reattached it`);

    // Workers that still run end before the database is read.
    yield* Effect.forEach(live(), (p) => Deferred.await(p.result), { discard: true }).pipe(
      Effect.timeout(patience),
      Effect.ignore,
    );

    checkPinned("at the end");

    const byRun = (column: string) =>
      new Map(
        all(`select id, ${column} as value from runs`).map((r) => [
          r.id as string,
          r.value as string | null,
        ]),
      );

    return {
      violations,
      controllers: incarnations,
      statements,
      killed,
      runs: byRun("status") as ReadonlyMap<string, string>,
      errors: byRun("error"),
      steps: new Map(
        all("select run_id, name, status from steps").map((r) => [
          `${r.run_id as string} ${r.name as string}`,
          r.status as string,
        ]),
      ),
      started,
      contended,
      asked,
      journal: all("select id from jobs").length,
      published,
    } satisfies Outcome;
  }).pipe(Effect.scoped);
