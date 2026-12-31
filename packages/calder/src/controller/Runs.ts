import { Domain } from "@calder-ci/api";
import { Deploy, Event, Flake, On } from "@calder-ci/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import * as Evaluators from "#/Evaluators.ts";
import * as Exec from "#/Exec.ts";
import * as HostMemory from "#/HostMemory.ts";
import { nixSettings } from "#/NixSettings.ts";
import * as Roots from "#/Roots.ts";
import { fetchWithin, malformed, only, storeDrv, storePath } from "#/StorePaths.ts";
import { placementToken, secretsDigest, sha256, taskKey } from "#/Keys.ts";
import * as Values from "#/Values.ts";
import type {
  EvaluatedBuilds,
  Job,
  JobEvent,
  JobResult,
  Mismatch,
  Outcome,
  PlannedStep,
  PlanSpec,
  Records,
  RunInfo,
} from "#/Protocol.ts";
import { sandboxed } from "#/Protocol.ts";
import {
  Agents,
  type AgentUsage,
  evaluationCap,
  evaluationTimeout,
  holdsWhole,
  reservation,
} from "./Agents.ts";
import { Cache, hashOf, pinName } from "./Cache.ts";
import { Comments } from "./Comments.ts";
import { Config } from "./Config.ts";
import * as Each from "./Each.ts";
import * as Estimates from "./Estimates.ts";
import * as Gate from "./Gate.ts";
import * as InFlight from "./InFlight.ts";
import { Hosting, isTangled } from "./Forge.ts";
import type { StatusState } from "./Gitea.ts";
import * as Hosts from "./Hosts.ts";
import { type Pool, Jobs, notStarted, type Usage } from "./Jobs.ts";
import * as Landing from "./Landing.ts";
import { Live } from "./Live.ts";
import { Mirror } from "./Mirror.ts";
import * as Outputs from "./Outputs.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import * as Slots from "./Slots.ts";
import { Statuses } from "./Statuses.ts";
import * as StepLog from "./StepLog.ts";
import * as Telemetry from "./Telemetry.ts";
import * as Tests from "./Tests.ts";
import * as Trust from "./Trust.ts";
import * as Waits from "./Waits.ts";
import { deployRefusal, leaseOf, Reported } from "./WorkerServer.ts";

const activeStatuses = ["queued", "planning", "running"] as const;

/**
 * How long a build that failed for an infrastructure reason (`Infrastructure`, such as a remote builder
 * whose SSH connection dropped) waits before each further attempt; it runs once more than this has
 * entries. Tests shorten them.
 */
export const InfrastructureRetries = Context.Reference<ReadonlyArray<Duration.Input>>(
  "calder/controller/InfrastructureRetries",
  {
    defaultValue: () => ["30 seconds", "2 minutes"],
  },
);

/**
 * When an agent's build output is looked for in the binary cache once its build passed, from then: its worker
 * published it before it passed, so these only ride out a cache that answered slowly.
 */
export const CacheLooks = Context.Reference<ReadonlyArray<Duration.Input>>(
  "calder/controller/CacheLooks",
  { defaultValue: () => ["0 seconds", "5 seconds", "15 seconds", "40 seconds"] },
);

/** A test's outcome as a worker reported it, with the number of that report (Tests `outcomes`). */
type HeardTest = Extract<JobEvent, { _tag: "Tests" }>["results"][number] & {
  readonly report: number;
};

/** How often a superseded run's running build asks again whether it should stop. */
const neededEvery = "30 seconds";

/**
 * How a build's expected time follows what it would build: the step's usual time, scaled by how many
 * derivations it builds against how many it usually builds, never above the usual time. Every run's
 * `m1` build has the same estimate otherwise, so a pull request that changes one file would queue
 * behind an older run's rebuild of the whole host. Nothing to build expects nothing; without a count
 * or a history of counts it is the usual time.
 */
export const sized = (estimate: number, building: number | null, typical: number | undefined) =>
  building === null
    ? estimate
    : building === 0
      ? 0
      : typical === undefined || typical <= 0
        ? estimate
        : estimate * Math.min(1, building / typical);

/** How many derivations `nix-store --realise --dry-run` says it would build, or null when it didn't say. */
export const toBuild = (stderr: string) => {
  if (/^this derivation will be built:/m.test(stderr)) return 1;
  const many = /^these (\d+) derivations will be built:/m.exec(stderr);

  if (many !== null) return Number(many[1]);

  return /will be fetched|^don't know how to build/m.test(stderr) ? 0 : null;
};

const duration = (ms: number) => Duration.format(Duration.millis(Math.round(ms / 1000) * 1000));

/** The remote builders of Nix's machines file (`/etc/nix/machines`): each one's address and systems. */
export const buildersOf = (machines: string) =>
  machines
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("@"))
    .map((line) => {
      const [uri = "", systems = ""] = line.split(/\s+/);

      return { uri, systems: systems.split(",") };
    });

/**
 * What the run workflow's activities do: plan a revision, execute one step, finish the run. Each reads
 * and writes the journal, so a resumed workflow sees what already happened.
 */
export class RunsCore extends Context.Service<
  RunsCore,
  {
    readonly plan: (runId: string) => Effect.Effect<PlanSpec | null>;
    /** Looks up the run each merge queue waits for, whose plan and builds go first; every `SpillEvery` by itself. */
    readonly findHeads: Effect.Effect<void>;
    /** Audits a project's footprint records against a fresh evaluation of its default branch's head. */
    readonly audit: (project: string) => Effect.Effect<ReadonlyArray<Mismatch>>;
    /**
     * Runs `effect`, a job on this host that takes no slot, once this host's memory has room for it
     * (Slots `hostGate`), as its slots' jobs do.
     */
    readonly local: <A, E, R>(
      claim: Slots.Claim,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly step: (runId: string, name: string) => Effect.Effect<Domain.StepStatus>;
    /** A build whose output already exists settles at once, without waiting for the builds it uses. */
    readonly built: (runId: string, name: string) => Effect.Effect<boolean>;
    /**
     * Ends what the run's workers that ran on while the controller restarted still do, for a run whose driver
     * runs none of its steps, such as one cancelled or superseded before the restart, or one that waits for
     * Gitea to vouch for its commit (Workflow.ts `resume`): waits for those whose
     * result is journaled (an action, a host deploy, a task that holds a lease), as a cancel waits for an
     * action, and settles their steps with it (`finishAdopted`). The others stop at once, its plan job's too,
     * instead of holding their slots until Jobs' sweep. `stop` stops them all, as for a run Calder no longer
     * trusts.
     */
    readonly settleAdopted: (
      runId: string,
      options?: { readonly stop?: boolean },
    ) => Effect.Effect<void>;
    readonly finish: (runId: string) => Effect.Effect<void>;
    readonly cancel: (runId: string, reason: string) => Effect.Effect<void>;
    /**
     * Cancels a run a newer one replaces: its waiting work never starts, and its running jobs stop, except
     * deploys, which finish, and builds the runs that go on may still want (`execute`'s `stops`).
     */
    readonly supersede: (runId: string, reason: string) => Effect.Effect<void>;
    /**
     * Puts steps of a planned run back to pending so the run runs them again, in place: `only`, or every
     * failed or died step with what ended without success downstream of it (`retryable`). Reopens a run
     * that ended. Returns the steps it reset, which the run's driver runs (Workflow.ts).
     */
    readonly retry: (
      runId: string,
      reason: string,
      options?: {
        readonly only?: ReadonlyArray<string>;
        /** Neither counts as a retry of the run nor tells Gitea and the step's log, such as for a step the driver runs again itself. */
        readonly quiet?: boolean;
        /** Waits until the `step`s of the steps it is about to reset returned, which still report after their rows ended. */
        readonly settled?: (names: ReadonlyArray<string>) => Effect.Effect<void>;
      },
    ) => Effect.Effect<ReadonlyArray<string>>;
    /** Blocked steps none of whose dependencies failed, died or is blocked any more, such as after a retry passed. */
    readonly unblocked: (runId: string) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * Completes once a step of the run changes after the call: its row, or what `changed` says. Taken
     * before reading the rows, it misses no change that comes after the read.
     */
    readonly changes: (runId: string) => Effect.Effect<void>;
    /** Says a step of the run changed, such as that its `step` returned, to what waits for `changes`. */
    readonly changed: (runId: string) => Effect.Effect<void>;
  }
>()("calder/controller/RunsCore") {}

/** What a step waits for before it runs: its dependencies, the steps it reads and those it runs after. */
const upstream = (s: PlannedStep) => [...s.needs, ...s.after, ...s.exits];

const failingSoFar = (rows: ReadonlyArray<Rows.StepRow>) => ({
  failing: rows.filter((x) => x.status === "failed" || x.status === "died").map((x) => x.name),
  left: rows.filter((x) => !Rows.terminal(x.status)).length,
});

/**
 * The steps a rerun runs again in place: every failed or died step, and every step downstream of one that
 * ended without passing, such as one it blocked. Steps that passed or were reused keep their result, and
 * steps that haven't ended wait for what runs again.
 */
export const retryable = (
  steps: ReadonlyArray<{
    readonly name: string;
    readonly status: Domain.StepStatus;
    readonly spec: PlannedStep;
  }>,
) => {
  const below = new Map<string, Array<string>>();

  for (const s of steps)
    for (const d of upstream(s.spec)) below.set(d, [...(below.get(d) ?? []), s.name]);
  const status = new Map(steps.map((s) => [s.name, s.status]));

  const seeds = steps
    .filter((s) => s.status === "failed" || s.status === "died")
    .map((s) => s.name);

  const picked = new Set(seeds);
  const seen = new Set(seeds);
  const queue = [...seeds];

  while (queue.length > 0) {
    for (const next of below.get(queue.shift()!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
      const s = status.get(next);

      if (s !== undefined && Rows.terminal(s) && !Rows.succeeded(s)) picked.add(next);
    }
  }

  return steps.map((s) => s.name).filter((n) => picked.has(n));
};

/** Why a publish failed, in one line: Nix's last `error:` line, or the error itself. */
const publishFailure = (error: Exec.ExecError): string => {
  if (error._tag !== "CommandFailed") return error.message;

  const lines = StepLog.plain(error.stderr)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  return (
    lines.findLast((line) => line.startsWith("error:")) ??
    lines.at(-1) ??
    `exit code ${error.exitCode}`
  );
};

/** This host's memory now, keeping `headroom` bytes free (HostMemory `now`); tests give their own. */
export const HostLive = Context.Reference<(headroom: number) => HostMemory.Live | null>(
  "calder/controller/HostLive",
  { defaultValue: () => (headroom) => HostMemory.now(headroom) },
);

/** How often agents' free slots are offered to the tasks waiting for this host's (Slots `spill`). */
export const SpillEvery = Context.Reference<Duration.Input>("calder/controller/SpillEvery", {
  defaultValue: () => "5 seconds",
});

/**
 * How long after it starts the controller wakes no agent's host for tasks waiting here. Agents whose
 * hosts are up reconnect within seconds of it listening, and a host switch restarted it, which a wake
 * started meanwhile would hold up: on srv-2 a failed wake of the tower failed the switch.
 */
export const RouseAfterStart = Context.Reference<Duration.Input>(
  "calder/controller/RouseAfterStart",
  { defaultValue: () => "3 minutes" },
);

/** How often the controller has the binary cache keep the builds that unfinished steps still read (Cache `keep`). */
export const RenewEvery = Context.Reference<Duration.Input>("calder/controller/RenewEvery", {
  defaultValue: () => "10 minutes",
});

/**
 * How long after it starts the controller refuses no step for want of an agent of its platform
 * (`refusal`): it knows no agent until each connected again, and it drives the runs before it listens for
 * them. A pull request's aarch64-darwin task would otherwise die before m1 is back.
 */
export const RefuseAfterStart = Context.Reference<Duration.Input>(
  "calder/controller/RefuseAfterStart",
  { defaultValue: () => "3 minutes" },
);

/**
 * How long the controller checks and roots the derivations an evaluation's worker reports as it goes
 * (`reported`) before it refuses the report.
 */
export const ReportLimit = Context.Reference<Duration.Input>("calder/controller/ReportLimit", {
  defaultValue: () => "30 seconds",
});

/** RunsCore, and what takes the builds a run's evaluation reports before it ends (WorkerServer `evaluated`). */
export const layerCore = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const config = yield* Config;
    const sql = yield* SqlClient.SqlClient;
    const jobs = yield* Jobs;
    const agents = yield* Agents;
    const mirror = yield* Mirror;
    const hosting = yield* Hosting;
    const statuses = yield* Statuses;
    const live = yield* Live;
    const telemetry = yield* Telemetry.Telemetry;
    const projects = yield* Projects;
    const spawner = yield* Exec.SpawnerTag;
    const registered = yield* Roots.Registered;
    const reportLimit = yield* ReportLimit;
    const cache = yield* Cache;
    const hosts = yield* Hosts.Hosts;
    const comments = yield* Comments;
    const estimates = yield* Estimates.Estimates;
    const infrastructureRetries = yield* InfrastructureRetries;
    const cacheLooks = yield* CacheLooks;
    const spillEvery = yield* SpillEvery;

    const rouseFrom =
      Date.now() + Duration.toMillis(Duration.fromInputUnsafe(yield* RouseAfterStart));

    const refuseFrom =
      Date.now() + Duration.toMillis(Duration.fromInputUnsafe(yield* RefuseAfterStart));

    // Steps a deploy or a preview waits for take one slot of each pool beyond its capacity, so they never
    // queue behind long checks: in studienbuch-20 a deploy waited 264 s for a task slot.
    const lane = 1;

    // The jobs of every pool that runs here share this host's memory (Config `jobs.headroom`). Remote
    // builds' pools don't: their memory is the builders'.
    const hostLive = yield* HostLive;

    const hostMemory =
      config.jobs.headroom === undefined
        ? undefined
        : Slots.hostGate({
            live: () => hostLive(config.jobs.headroom!),
            each: Math.floor((config.jobs.memory ?? 0) / Math.max(1, config.jobs.slots.tasks)),
          });

    const waits = yield* Waits.Waits;

    const waitsIn = (pool: string, platform?: string) => ({
      in: waits,
      as: { pool, ...(platform === undefined ? {} : { platform }) },
    });

    /** Runs what waits for the outcome of other work of a step's. */
    const depending = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      waits.during(Waits.steps, "dependency", effect);

    const slots = {
      // One plan per project at a time: two of infra's plans side by side, a pull request's and a push's,
      // held 8.7 GB of the 8 GiB jobs slice and both ran past 30 minutes. A long plan also leaves the other
      // slots to other projects: three of infra's pull requests once held every plan slot for an hour while
      // every other project's runs stayed in planning.
      plans: Slots.make({
        capacity: config.jobs.slots.plans,
        waits: waitsIn("plans"),
        maxPerProject: 1,
        memory: hostMemory,
      }),
      // Builds' evaluations, one per project at a time like plans, but apart from them: a plan leaves its
      // builds to them and holds at most 0.3 GiB, while one on srv-2 took up to 113 minutes, and infra's pull
      // requests' plans waited up to three hours behind them in one slot.
      evaluations: Slots.make({
        capacity: config.jobs.slots.evaluations ?? config.jobs.slots.plans,
        waits: waitsIn("evaluations"),
        maxPerProject: 1,
        memory: hostMemory,
      }),
      builds: Slots.make({
        capacity: config.jobs.slots.builds,
        lane,
        memory: hostMemory,
        waits: waitsIn("builds", config.system),
      }),
      // Each other system's builds wait for its remote builders apart, so one that is unavailable stalls only its own.
      remoteBuilds: new Map<string, Slots.Slots>(),
      // One project's shards may not take every task slot, so other projects can always start.
      tasks: Slots.make({
        capacity: config.jobs.slots.tasks,
        waits: waitsIn("tasks"),
        perProject: Math.max(1, config.jobs.slots.tasks - 1),
        lane,
        memory: hostMemory,
      }),
      actions: Slots.make({
        capacity: config.jobs.slots.actions,
        lane,
        memory: hostMemory,
        waits: waitsIn("actions"),
      }),
      // Agents limit themselves and order the jobs that wait for them. A limit here, 64 until 24 Dec, kept
      // up to 33 jobs from asking for an agent while others waited for a busy one.
      agents: Slots.make({ capacity: Number.POSITIVE_INFINITY }),
      // Jobs here that take no slot, such as a push's branch rules and the audit's: only this host's memory
      // holds them back.
      unslotted: Slots.make({
        capacity: Number.MAX_SAFE_INTEGER,
        memory: hostMemory,
        waits: waitsIn("unslotted"),
      }),
    };

    /** Every pool, the remote builds' of each system included. */
    const pools = () => [
      slots.plans,
      slots.evaluations,
      slots.builds,
      ...slots.remoteBuilds.values(),
      slots.tasks,
      slots.actions,
      slots.agents,
      slots.unslotted,
    ];

    const cancels = new Map<string, Deferred.Deferred<string>>();

    const signal = (map: Map<string, Deferred.Deferred<string>>) => (runId: string) => {
      let d = map.get(runId);

      if (d === undefined) {
        d = Deferred.makeUnsafe<string>();
        map.set(runId, d);
      }

      return d;
    };

    const cancelSignal = signal(cancels);
    const supersedes = new Map<string, Deferred.Deferred<string>>();
    const supersedeSignal = signal(supersedes);

    /** Per run, what completes once one of its steps changes next (`changes`), replaced then. */
    const changing = new Map<string, Deferred.Deferred<void>>();

    /**
     * Completes once a step of the run changes after the call: its row, as `publishStep` says, or what
     * `changed` says. Taken before reading the rows, it misses no change that comes after the read.
     */
    const changes = (runId: string) => {
      let change = changing.get(runId);

      if (change === undefined) {
        change = Deferred.makeUnsafe<void>();
        changing.set(runId, change);
      }

      return Deferred.await(change);
    };

    const changed = (runId: string) =>
      Effect.sync(() => {
        const change = changing.get(runId);

        if (change === undefined) return;
        changing.delete(runId);
        Deferred.doneUnsafe(change, Effect.void);
      });

    /** Each builder host of another system gets as many build slots as this host. */
    const builders = buildersOf(
      existsSync("/etc/nix/machines") ? readFileSync("/etc/nix/machines", "utf8") : "",
    );

    const buildSlots = (system: string | null) => {
      if (system === null || system === config.system) return slots.builds;
      const hosts = Math.max(1, builders.filter((b) => b.systems.includes(system)).length);

      const pool =
        slots.remoteBuilds.get(system) ??
        Slots.make({
          capacity: config.jobs.slots.builds * hosts,
          lane,
          waits: waitsIn("builds", system),
        });

      slots.remoteBuilds.set(system, pool);

      return pool;
    };

    /** Result keys a task's job runs for right now, in any run of a project. */
    const flights = new Map<string, ReturnType<typeof InFlight.make>>();

    const flightsOf = (project: string) => {
      const known = flights.get(project) ?? InFlight.make();
      flights.set(project, known);

      return known;
    };

    /** The rows of `results` that a project's own runs made. */
    const ofProject = (project: string) =>
      sql`exists (select 1 from runs where runs.id = results.run_id and runs.project = ${project})`;

    /** What adopted workers hold until their steps take them over (`claimFor`), by `<run>\0<step>`. */
    const adoptedClaims = new Map<string, InFlight.Claim>();
    /** Derivations a build job builds right now, in any run: a build of the same one waits for it without a slot. */
    const builds = InFlight.make();
    /** This host's slots in use, by `<pool>/<project>`; each agent numbers its own (Agents `run`'s `workspaces`). */
    const workspaces = new Map<string, Set<number>>();

    /**
     * Bytes of this host's memory a Nix build reserves: what it declares it holds (`Nix.build`'s
     * `reserve`), or null for the fallback. Its worker's own peak says nothing of it: the build runs under
     * nix-daemon, in another cgroup, and nothing measures it there.
     */
    /**
     * The most memory a job of the step is expected to hold: its own last peaks, or for a step never
     * measured, the most any of the project's steps held, so a new step doesn't crowd an agent.
     */
    const expectedMemory = (run: { readonly project: string }, step: string) =>
      Effect.map(estimates.memory(run.project), (peaks) => {
        const own = peaks.get(step);

        return own ?? (peaks.size === 0 ? null : Math.max(...peaks.values()));
      });

    // Workers adopted after a restart keep their slot and workspace until they finish, so no new job
    // lands in a workspace that is still in use.
    for (const adopted of jobs.adopted()) {
      const { spec, pool, placement } = adopted;

      // One whose worker reported its result runs nothing, and a host's reconciler follows an apply.
      if (adopted.finished || spec._tag === "Apply") continue;

      // Taken before any run is driven again, or the run would claim the same slots for new jobs.
      if (spec._tag === "Plan") {
        const release = slots.plans.reserve(spec.run.project);
        yield* jobs.settled(adopted.id).pipe(Effect.ensuring(release), Effect.forkScoped);
        continue;
      }

      const index =
        spec.workspace === null || placement !== null
          ? null
          : Number(/slot-(\d+)$/.exec(spec.workspace)?.[1] ?? Number.NaN);

      const key = `${pool}/${spec.run.project}`;

      if (index !== null && !Number.isNaN(index)) {
        workspaces.set(key, (workspaces.get(key) ?? new Set<number>()).add(index));
      }

      // A build's job holds a build slot, also before its derivation is known, and evaluating builds an
      // evaluation slot.
      const row = yield* Rows.loadStep(spec.run.id, spec.step).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );

      const planned = row === undefined ? null : Rows.spec(row);
      const build = planned?.build ?? null;

      const held =
        placement !== null
          ? slots.agents
          : (planned?.action ?? null) !== null
            ? slots.actions
            : spec.evaluate !== undefined
              ? slots.evaluations
              : build === null
                ? slots.tasks
                : buildSlots(build.system);

      // Exactly as much of this host's memory as the job reserved when it started (Slots `hostGate`).
      const release = held.reserve(spec.run.project, undefined, adopted.reserved);
      // Its task's key, so no other run starts the key while it runs. A shard's or file's own keys aren't
      // known here; those run again beside it as before.
      const at = `${spec.run.id}\0${spec.step}`;
      const task = planned?.task ?? null;

      if (
        spec.evaluate === undefined &&
        spec.shard === null &&
        task !== null &&
        task.each === null &&
        row?.key !== null &&
        row?.key !== undefined
      )
        adoptedClaims.set(at, yield* flightsOf(spec.run.project).hold([row.key]));

      // A build's reserve too, so its agent takes no job into the memory the build still holds.
      const reserve =
        spec.evaluate === undefined && placement === null ? build?.reserve : undefined;

      const holding = yield* Scope.make();

      if (reserve !== undefined)
        yield* agents
          .hold(reserve.agent, reserve.memory, {
            label: `${spec.run.id} ${spec.step}`,
            running: true,
          })
          .pipe(Scope.provide(holding));

      yield* jobs
        .settled(adopted.id)
        .pipe(
          Effect.ensuring(release),
          Effect.ensuring(Scope.close(holding, Exit.void)),
          Effect.ensuring(Effect.sync(() => index !== null && workspaces.get(key)?.delete(index))),
          Effect.forkScoped,
        );
      // Its key stays taken until its step has recorded the result, or another run would start the same work.
      // Let go if no step took it over.
      yield* jobs.released(adopted.id).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            const claim = adoptedClaims.get(at);
            adoptedClaims.delete(at);

            return claim?.release() ?? Effect.void;
          }),
        ),
        Effect.forkScoped,
      );
    }

    /** A slot on this host, the lowest free one, until the scope closes. */
    const workspace = (pool: Pool, project: string) => {
      const key = `${pool}/${project}`;

      return Effect.acquireRelease(
        Effect.sync(() => {
          const used = workspaces.get(key) ?? new Set<number>();
          workspaces.set(key, used);
          let i = 0;

          while (used.has(i)) i++;
          used.add(i);

          return i;
        }),
        (i) => Effect.sync(() => workspaces.get(key)?.delete(i)),
      ).pipe(Effect.map((i) => join(config.stateDir, "workspaces", pool, project, `slot-${i}`)));
    };

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /** Reads the run's steps `names` whenever a step of the run changes, until `done` says what they came to. */
    const until = <A>(
      runId: string,
      names: ReadonlyArray<string>,
      done: (
        rows: ReadonlyArray<{
          readonly name: string;
          readonly status: Domain.StepStatus;
          readonly wanted: number;
        }>,
      ) => A | undefined,
    ) =>
      Effect.gen(function* () {
        while (true) {
          const change = changes(runId);

          const rows = yield* db(
            sql<{
              name: string;
              status: Domain.StepStatus;
              wanted: number;
            }>`select name, status, wanted from steps where run_id = ${runId} and ${sql.in("name", names)}`,
          );

          const outcome = done(rows);

          if (outcome !== undefined) return outcome;
          yield* change;
        }
      });

    /** Waits until the run's steps `names` ended. */
    const ended = (runId: string, names: ReadonlyArray<string>) =>
      names.length === 0
        ? Effect.void
        : until(runId, names, (rows) =>
            rows.every((r) => Rows.terminal(r.status)) ? true : undefined,
          ).pipe(Effect.asVoid);

    // Runs that ended while the controller was down keep no roots for their derivations.
    const active = yield* db(
      sql<{ id: string }>`select id from runs where ${sql.in("status", activeStatuses)}`,
    );

    // A while after the first prune (Db `retention`), whose cold reads take the disk.
    yield* Outputs.sweep(config.stateDir, mirror.branches).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(Exec.SpawnerTag, spawner),
      Effect.catchCause((cause) => Effect.logWarning("sweeping task outputs failed", cause)),
      Effect.repeat(Schedule.spaced("6 hours")),
      Effect.delay("25 minutes"),
      Effect.forkScoped,
    );

    yield* Outputs.sweepDerivations(config.stateDir, new Set(active.map((r) => r.id))).pipe(
      Effect.catch((e) =>
        Effect.logWarning("could not drop the derivation roots of ended runs", e),
      ),
    );

    /** Marks a step running whose work started outside `execute`, such as a trial its host's agent took. */
    const markRunning = (run: Rows.RunRow, name: string) =>
      Effect.gen(function* () {
        const started =
          yield* db(sql`update steps set status = 'running', started_at = coalesce(started_at, ${Date.now()}),
          attempts = max(attempts, 1), waiting = null where run_id = ${run.id} and name = ${name}
          and status in ('pending', 'queued', 'running') returning name`);

        if (started.length === 0) return;
        yield* publishStep(run.id, name);
        yield* status(run, `calder/${name}`, "pending", "running");
      });

    /** Records what a step waits for, or that it no longer waits (null). */
    const waiting = (runId: string, name: string, reason: string | null) =>
      db(sql`update steps set waiting = ${reason} where run_id = ${runId} and name = ${name}`).pipe(
        Effect.andThen(publishStep(runId, name)),
      );

    const repoOf = (project: string) => projects.get(project)!.repo;
    const link = (runId: string) => `${config.publicUrl.replace(/\/$/, "")}/#/run/${runId}`;

    const defaultBranchOf = (project: string) => projects.get(project)?.defaultBranch;

    /** Who a run's jobs run as. A run of the default branch is one of a commit on it (Workflow `create`). */
    const poolOf = (run: Rows.RunRow): Pool => Rows.provenanceOf(run, defaultBranchOf(run.project));

    /** The deploy lease a step of the run holds with `lease` (WorkerServer.ts `leaseOf`). */
    const leaseKeyOf = (run: Rows.RunRow, lease: boolean | string | undefined) =>
      leaseOf(
        { project: run.project, branch: run.branch, event: JSON.parse(run.event) as Domain.Event },
        lease,
        defaultBranchOf(run.project),
      ).key;

    /** Whether a run is one of a push to its project's default branch. */
    const pushOfMain = (run: Rows.RunRow) => {
      const event = JSON.parse(run.event) as Domain.Event;

      return event._tag === "Push" && event.branch === projects.get(run.project)?.defaultBranch;
    };

    const isRelease = (run: Rows.RunRow) => Domain.isRelease(JSON.parse(run.event) as Domain.Event);

    /** The steps, as `<run>\0<step>`, whose jobs steps of release checks wait for (`awaiting`), by check. */
    const awaited = new Set<{ readonly by: string; readonly steps: ReadonlyArray<string> }>();

    /** Whether a step's jobs go as a release check's do (Slots `release`): it is one's, or one waits for them now. */
    const asRelease = (run: Rows.RunRow, step: string) =>
      isRelease(run) ||
      [...awaited].some(
        ({ by, steps }) =>
          steps.includes(`${run.id}\0${step}`) &&
          // One that was cancelled or replaced may still wait for a setup.
          ![cancelSignal(by), supersedeSignal(by)].some(Deferred.isDoneUnsafe),
      );

    /**
     * Has the jobs of `steps`, other runs', go as a release check's do while `run`, if it is one, waits for them
     * with `wait`: behind a pull request's install of the same dependencies it would wait as long as that does.
     */
    const awaiting = <A, E, R>(
      run: Rows.RunRow,
      steps: ReadonlyArray<string>,
      wait: Effect.Effect<A, E, R>,
    ) =>
      isRelease(run)
        ? Effect.acquireUseRelease(
            Effect.sync(() => {
              const waits = { by: run.id, steps };
              awaited.add(waits);

              return waits;
            }),
            () => wait,
            (waits) => Effect.sync(() => awaited.delete(waits)),
          )
        : wait;

    /** The run each project's merge queue waits for (Rows `mergeHead`), looked up every `spillEvery` below. */
    const heads = new Map<string, string | null>();

    /** Whether that is this run, asked each time a queue picks, since it changes while a job waits. */
    const asHead = (run: Rows.RunRow) => () => heads.get(run.project) === run.id;

    /** A background check's run: its jobs take only slots nothing else wants (Slots `background`). */
    const backgroundOf = (run: Rows.RunRow) => {
      const event = JSON.parse(run.event) as Domain.Event;

      return event._tag === "Check" && event.background === true;
    };

    const largeEvaluations = (run: Rows.RunRow) =>
      projects.get(run.project)?.largeEvaluations === true;

    const publishRun = (runId: string) =>
      Effect.gen(function* () {
        const row = yield* db(Rows.loadRun(runId));

        if (row === undefined) return;
        // A host that comes back starts its deploy, whose step change publishes the run again.
        const [run] = yield* db(Rows.runsWithAway([row], agents.awaySince));
        yield* live.publish({ _tag: "RunChanged", run: run! });
      });

    const publishStep = (runId: string, name: string) =>
      Effect.gen(function* () {
        yield* changed(runId);
        const row = yield* db(Rows.loadStep(runId, name));
        const run = yield* db(Rows.loadRun(runId));

        if (row === undefined || run === undefined) return;
        yield* estimates.stepSettled(run.project, row);
        const estimate = (yield* estimates.steps(run.project)).get(name) ?? null;

        const failingTests =
          row.status === "failed" ? yield* db(Rows.failingTests(runId, name)) : [];

        yield* live.publish({ _tag: "StepChanged", step: Rows.step(row, estimate), failingTests });
        yield* comments.touch(runId);
      });

    /**
     * Sends Gitea a status of the run's commit, without waiting for it (Statuses.ts). A run whose project is
     * gone, which the driver cancels and finishes, has no repository to send it to, and Tangled takes none.
     * A check is a trial, so it says nothing of its commit: a pull request with that head has its own run's
     * result, which branch rules read by name and other readers together with every status of the commit.
     */
    const status = (run: Rows.RunRow, context: string, state: StatusState, description: string) => {
      const project = projects.get(run.project);

      return project === undefined ||
        isTangled(project.repo) ||
        (JSON.parse(run.event) as Domain.Event)._tag === "Check"
        ? Effect.void
        : statuses.post(project.repo, run.sha, {
            context,
            state,
            description,
            targetUrl: link(run.id),
          });
    };

    /** The run's event, in which a pull request that runs like a fork's is one, so its plan has no previews. */
    const workerEvent = (run: Rows.RunRow): Domain.Event => {
      const event = JSON.parse(run.event) as Domain.Event;

      return event._tag === "PullRequest" && run.fork === 1 ? { ...event, fork: true } : event;
    };

    const runInfo = (run: Rows.RunRow, pipelineDir: string): RunInfo => ({
      id: run.id,
      project: run.project,
      number: run.number,
      revision: run.sha,
      branch: run.branch,
      trust: run.trust,
      event: workerEvent(run),
      flake: mirror.flake(run.project, run.sha),
      mirror: mirror.path(run.project),
      mirrors: mirror.byUrl(),
      pipelineDir,
      system: config.system,
    });

    const logTo = StepLog.logTo(live, telemetry);

    // ------------------------------------------------------------------------------------------- plan

    /**
     * How long a plan may take before it ends the run. Infra's six hosts plan in about three minutes on the
     * tower and ten on srv-2; a plan stuck far past that would otherwise hold its project's slot for the
     * worker's four hours.
     */
    const planTimeout = Duration.minutes(30);

    const timedOut: JobResult = {
      _tag: "Died",
      message: `planning took longer than ${Duration.toMinutes(planTimeout)} minutes, so it was stopped`,
    };

    /**
     * Ends a run that could not be planned, unless a cancel came in first: `Died` when planning ended without
     * an answer, such as its worker killed, `PlanFailed` when the revision's pipeline didn't plan. One that
     * died on its second try says why the first did too.
     */
    const unplanned = (run: Rows.RunRow, why: string, tag: "PlanFailed" | "Died" = "PlanFailed") =>
      Effect.gen(function* () {
        const message =
          tag === "Died" && typeof run.plan_died === "string"
            ? `${why} (attempt 2 of 2; the first ended because ${run.plan_died})`
            : why;

        const ended =
          yield* db(sql`update runs set status = 'errored', error = ${message}, error_tag = ${tag}, finished_at = ${Date.now()}
        where id = ${run.id} and status in ('queued', 'planning') returning id`);

        if (ended.length === 0) return null;
        yield* db(Rows.forgetJobs(run.id, "plan"));
        yield* status(run, "calder", "error", message.split("\n")[0]!);
        yield* telemetry.exportSpan({
          traceId: run.trace_id,
          spanId: run.span_id,
          parentId: null,
          name: `${run.project} #${run.number}`,
          start: run.created_at,
          end: Date.now(),
          error: true,
          attributes: {
            "calder.project": run.project,
            "calder.run": run.id,
            "calder.error": message,
          },
        });
        yield* publishRun(run.id);

        return null;
      });

    /**
     * A push to a branch no rule names, for example: nothing to run, keep or report on the commit. Whoever
     * follows the run, such as `calder trigger`, still sees it end and why.
     */
    const matchesNoRule = (run: Rows.RunRow, event: Domain.Event) =>
      Effect.gen(function* () {
        const reason = `no rule of ${run.project} runs anything for ${Event.describe(event)}`;
        yield* db(
          sql`update runs set status = 'cancelled', error = ${reason}, finished_at = ${Date.now()} where id = ${run.id}`,
        );
        yield* publishRun(run.id);
        yield* db(Rows.forgetJobs(run.id));
        yield* db(sql`delete from runs where id = ${run.id}`);
        yield* Effect.logInfo(`${run.id} matches no rule, dropped`);

        return null;
      });

    /**
     * Keeps which branches the push rules of `.calder/` tree `tree` name, and whether it has a rule for closed
     * pull requests, which an older worker doesn't say. A pull request's plan job runs the pull request's code,
     * so only a trusted run's answer is kept.
     */
    const rememberRules = (
      run: Rows.RunRow,
      tree: string,
      { pushes, closes }: Pick<PlanSpec, "pushes" | "closes">,
    ) =>
      run.trust !== "trusted"
        ? Effect.void
        : db(sql`insert into pipeline_pushes (project, tree, branches, closes)
      values (${run.project}, ${tree}, ${JSON.stringify(pushes)}, ${closes === undefined ? null : Number(closes)})
      on conflict do update set branches = excluded.branches, closes = coalesce(excluded.closes, closes)`);

    /**
     * Notes that the run's plan job's worker ended without a result, so the run plans again: noted before the
     * second job starts, a restart in between gives it no third. False for a run that did so already, or was
     * cancelled meanwhile.
     */
    const plansAgain = (runId: string, why: string) =>
      Effect.map(
        db(sql`update runs set plan_died = ${why}
        where id = ${runId} and status = 'planning' and plan_died is null returning id`),
        (noted) => noted.length > 0,
      );

    /** The run's plan, null where it ended without one, or `again` where its worker died and it may plan once more. */
    const planOnce = (runId: string) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));

        if (run === undefined || run.status === "cancelled") return null;

        const kept = yield* db(Rows.loadPlan(runId));
        // The pool its plan job runs in, which the plan and its records carry: an adopted worker's, or the
        // run's as a fresh job is dispatched, since the project's default branch may change while it waits.
        let pool = poolOf(run);

        if (kept !== undefined) {
          // A run that planned before migration 0033, driven again such as by a retry, gets its columns now.
          if (run.reuse === null || run.reuse === undefined)
            yield* db(
              sql`update runs set reuse = ${kept.reuse}, app = ${kept.app}, shells = ${JSON.stringify(Rows.shellsOf(kept))}
              where id = ${runId}`,
            );

          return kept;
        }

        const now = Date.now();

        // A cancel that came since the read wins: the driver then finishes the run.
        const planning = yield* db(
          sql`update runs set status = 'planning', started_at = ${now}
          where id = ${runId} and status in ('queued', 'planning') returning id`,
        );

        if (planning.length === 0) return null;
        yield* publishRun(runId);

        const event = JSON.parse(run.event) as Domain.Event;
        const log = logTo(run, "plan", run.span_id, null);
        const earlier = yield* db(Rows.earlierPlan(run, projects.get(run.project)?.defaultBranch));

        // The earlier plan the job takes, whose derivations its result is read against (Rows.trustedAttrs).
        const handed =
          earlier === null
            ? null
            : {
                revision: earlier.revision,
                derivations: earlier.derivations,
                ...(earlier.app === undefined ? {} : { app: earlier.app }),
              };

        const stoppedRun = Effect.raceFirst(
          Deferred.await(cancelSignal(runId)),
          Deferred.await(supersedeSignal(runId)),
        ).pipe(Effect.as(Option.none()));

        // Its plan job's worker, which ran on while the controller restarted and holds its plan slot. It goes
        // on only with the earlier plan this controller would hand a new job, and counts only if it started. One
        // that died meanwhile has no plan to take, and counts as a try.
        const found = jobs.adopted().find((a) => a.spec._tag === "Plan" && a.spec.run.id === runId);

        const adopted =
          found?.spec._tag === "Plan" &&
          (found.finished ||
            (found.pool === pool && Equal.equals(found.spec.earlier ?? null, handed)))
            ? found
            : undefined;

        if (found !== undefined && adopted === undefined) yield* jobs.abandon(found.id);

        const resumed =
          adopted === undefined
            ? undefined
            : yield* Effect.raceFirst(
                jobs.reattach(adopted.id, log).pipe(
                  // One whose worker reported its result before the restart has it, however long that was.
                  Effect.timeoutOption(
                    adopted.finished
                      ? Duration.infinity
                      : Duration.millis(
                          Math.max(
                            0,
                            Duration.toMillis(planTimeout) - (Date.now() - adopted.startedAt),
                          ),
                        ),
                  ),
                  Effect.map((done) =>
                    Option.some(Option.getOrElse(done, () => ({ result: timedOut }))),
                  ),
                ),
                stoppedRun,
              );

        const taken =
          resumed !== undefined && Option.isSome(resumed) && resumed.value.result === notStarted
            ? undefined
            : resumed;

        // What a fresh plan job reads from the forge, which an adopted one's worker already has.
        const pipelineDir =
          taken !== undefined
            ? { dir: "", error: null, tag: null }
            : yield* mirror.fetch(run.project).pipe(
                Effect.andThen(mirror.pipelineDir(run.project, run.sha)),
                Effect.map((dir) => ({ dir, error: null, tag: null })),
                Effect.catch((e) =>
                  Effect.succeed({
                    dir: null,
                    error:
                      e._tag === "NoPipeline" ? "no .calder/ci.ts at this revision" : e.message,
                    tag: e._tag === "NoPipeline" ? ("PlanFailed" as const) : ("Died" as const),
                  }),
                ),
              );

        if (pipelineDir.dir === null)
          return yield* unplanned(
            run,
            pipelineDir.error ?? "could not read the revision",
            pipelineDir.tag ?? "Died",
          );

        // A push to another branch than the default, such as one with a pull request open, which has its own
        // run, mostly matches no rule, and nor does a closed pull request in a project without previews. Which
        // branches the push rules name, and whether a rule is for closed pull requests, comes from an earlier
        // plan of the same pipeline, or else from a job that only reads ci.ts and needs no plan slot, so such
        // a run never waits behind another run's evaluation of the flake.
        const tree = yield* mirror.pipelineTree(run.project, run.sha);

        if (
          taken === undefined &&
          tree !== null &&
          (event._tag === "PullRequestClosed" ||
            (event._tag === "Push" && event.branch !== projects.get(run.project)?.defaultBranch))
        ) {
          const [row] = yield* db(
            sql<{
              branches: string;
              closes: number | null;
            }>`select branches, closes from pipeline_pushes where project = ${run.project} and tree = ${tree}`,
          );

          const known: Pick<PlanSpec, "pushes" | "closes"> = {
            pushes: row === undefined ? undefined : JSON.parse(row.branches),
            closes: typeof row?.closes === "number" ? row.closes === 1 : undefined,
          };

          /** Whether a rule is for the event, or undefined where the rules don't say. */
          const named = ({ pushes, closes }: typeof known) =>
            event._tag === "Push"
              ? pushes?.some((pattern) => On.matchesBranch(pattern, event.branch))
              : closes;

          const stopped = Effect.raceFirst(
            Deferred.await(cancelSignal(runId)),
            Deferred.await(supersedeSignal(runId)),
          ).pipe(Effect.as("stopped" as const));

          const matches =
            named(known) ??
            (yield* Effect.raceFirst(
              slots.unslotted
                .with(
                  {
                    project: run.project,
                    expected: 0,
                    run: run.created_at,
                    label: `${run.id}'s rules`,
                    owner: run.id,
                  },
                  jobs.run(
                    {
                      _tag: "Plan",
                      run: runInfo(run, pipelineDir.dir),
                      rules: true,
                    },
                    { pool, onEvent: log },
                  ),
                )
                .pipe(
                  Effect.timeoutOption(planTimeout),
                  Effect.map((done) =>
                    Option.isSome(done) && done.value.result._tag === "Planned"
                      ? done.value.result.plan
                      : undefined,
                  ),
                  Effect.tap((plan) =>
                    plan?.pushes === undefined ? Effect.void : rememberRules(run, tree, plan),
                  ),
                  Effect.map((plan) => (plan === undefined ? undefined : named(plan))),
                ),
              stopped,
            ));

          if (matches === "stopped") return null;

          if (matches === false) return yield* matchesNoRule(run, event);
        }

        const job: Job = {
          _tag: "Plan",
          run: runInfo(run, pipelineDir.dir),
          earlier: handed,
        };

        const claim: Slots.Claim = {
          project: run.project,
          expected: 0,
          run: run.created_at,
          // A push to the default branch and a release check go before every other plan, so they wait for at
          // most the plan that runs, which the timeout bounds.
          critical: pushOfMain(run) || isRelease(run),
          head: asHead(run),
          label: `${run.id}'s plan`,
          owner: run.id,
        };

        const waits = taken === undefined ? slots.plans.waitsFor(claim) : null;

        if (waits !== null)
          yield* log({
            _tag: "Log",
            stream: "calder",
            text: `waiting for a plan slot (${waits})`,
            timestamp: Date.now(),
          });

        const planned =
          taken ??
          (yield* Effect.raceFirst(
            // Records are read once the plan has its slot, so it sees what the plan ahead of it recorded.
            slots.plans
              .with(
                claim,
                Effect.suspend(() => {
                  pool = poolOf(run);

                  return Effect.flatMap(db(Rows.records(run, pool)), (records) =>
                    jobs
                      .run(
                        { ...job, ...(records === undefined ? {} : { records }) },
                        {
                          pool,
                          onEvent: log,
                          large: largeEvaluations(run),
                          adoptable: true,
                        },
                      )
                      .pipe(Effect.timeoutOption(planTimeout)),
                  );
                }),
              )
              .pipe(
                Effect.map((done) =>
                  Option.some(Option.getOrElse(done, () => ({ result: timedOut }))),
                ),
              ),
            stoppedRun,
          ));

        const result = Option.getOrUndefined(planned)?.result;

        // Its worker and all it started are gone (Jobs `follow`), so a second one never runs beside it.
        if (
          result?._tag === "Died" &&
          (result.killed === true || result.exited === true) &&
          (yield* plansAgain(runId, result.message))
        ) {
          yield* log({
            _tag: "Log",
            stream: "calder",
            text: `${result.message}, so the run plans again (attempt 2 of 2)`,
            timestamp: Date.now(),
          });

          return "again" as const;
        }

        if (result === undefined) return null;

        if (result._tag !== "Planned") {
          return yield* unplanned(
            run,
            result._tag === "PlanFailed"
              ? result.message
              : result._tag === "Died"
                ? result.message
                : "planning failed",
            result._tag === "PlanFailed" ? "PlanFailed" : "Died",
          );
        }

        // A pull request's plan job ran its ci.ts: attribute paths outside the grammar never reach an evaluation.
        const paths = [
          ...result.plan.steps.flatMap((s) => (s.build === null ? [] : [s.build.attr])),
          ...Object.keys(result.plan.derivations ?? {}),
          ...(result.plan.deferred ?? []),
        ];

        const refused = [...new Set(paths.filter((path) => Flake.components(path) === null))];

        if (refused.length > 0)
          return yield* unplanned(
            run,
            `${refused.join(", ")}: not an attribute path Calder evaluates`,
          );

        const derived = Object.entries(result.plan.derivations ?? {}).find(
          ([, d]) => d !== null && malformed(d) !== null,
        );

        if (derived !== undefined)
          return yield* unplanned(run, `${derived[0]}: ${malformed(derived[1]!)}`);

        // A build's derivation, output and system each, as far as the plan knows them.
        const built = result.plan.steps.flatMap((s) => {
          const b = s.build;

          if (b === null) return [];

          const why =
            b.drv !== null && !storeDrv.test(b.drv)
              ? `its derivation ${JSON.stringify(b.drv)} isn't one in the store`
              : b.out !== null && !storePath.test(b.out)
                ? `its output ${JSON.stringify(b.out)} isn't a path in the store`
                : b.system !== null && !/^[A-Za-z0-9_-]+$/.test(b.system)
                  ? `its system ${JSON.stringify(b.system)} isn't a system`
                  : null;

          return why === null ? [] : [`${b.attr}: ${why}`];
        });

        if (built.length > 0) return yield* unplanned(run, built[0]!);

        // Footprints go to their own tables, not into the stored plan, and only the controller says what a trusted run may take.
        const { recorded, held: _, trusted: _claimed, ...planned_ } = result.plan;

        if (recorded !== undefined) yield* db(Rows.keepRecords(run, pool, recorded));

        for (const [attr, evaluation] of Object.entries(result.plan.fromRecords ?? {})) {
          yield* db(
            sql`insert into run_records (run_id, attr, evaluation) values (${run.id}, ${attr}, ${evaluation}) on conflict do nothing`,
          );
        }

        // What the reused plan took from records, this run took too, so the audit lists it with that plan's run.
        const reused = result.plan.reused;

        if (
          reused !== undefined &&
          earlier !== null &&
          reused.revision === earlier.revision &&
          reused.attrs.length > 0
        ) {
          yield* db(sql`insert into run_records (run_id, attr, evaluation) select ${run.id}, attr, evaluation from run_records
          where run_id = ${earlier.run} and ${sql.in("attr", reused.attrs)} on conflict do nothing`);
        }

        const trusted =
          run.trust === "pr" && run.fork === 0 && event._tag === "PullRequest"
            ? yield* db(Rows.trustedAttrs(run.project, result.plan, earlier))
            : undefined;

        const spec = {
          ...planned_,
          steps: Rows.criticalPath(result.plan.steps, run.fork === 1),
          ...(trusted === undefined ? {} : { trusted }),
        };

        if (tree !== null && spec.pushes !== undefined) yield* rememberRules(run, tree, spec);

        // What a merge into the branch builds, kept apart from the plan, which retention prunes, and kept also
        // when the branch's run runs nothing. A push of a branch other than the default that the push rules don't
        // name is dropped before it plans, so it records nothing.
        if (
          run.trust === "trusted" &&
          run.branch !== null &&
          (event._tag === "Push" || event._tag === "Schedule" || event._tag === "Manual")
        ) {
          yield* db(sql`insert into pipeline_generated (project, branch, generated, regenerated, run_created_at)
          values (${run.project}, ${run.branch}, ${JSON.stringify(spec.generated ?? [])},
            ${JSON.stringify(spec.regenerated ?? [])}, ${run.created_at})
          on conflict do update set generated = excluded.generated, regenerated = excluded.regenerated,
            run_created_at = excluded.run_created_at
          where excluded.run_created_at >= pipeline_generated.run_created_at`);
        }

        // The default branch's plan says which schedules exist, even when its push runs nothing.
        if (event._tag === "Push" && event.branch === projects.get(run.project)?.defaultBranch) {
          yield* db(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`delete from schedules where project = ${run.project}`;

                for (const cron of spec.schedules)
                  yield* sql`insert into schedules (project, cron) values (${run.project}, ${cron})`;
              }),
            ),
          );
        }

        if (spec.steps.length === 0 && !spec.filtered) return yield* matchesNoRule(run, event);

        // A cancel that came in while the plan job ran wins.
        const stored = yield* db(
          sql.withTransaction(
            Effect.gen(function* () {
              const updated =
                yield* sql`update runs set status = 'running', planned_at = ${Date.now()}, reuse = ${spec.reuse},
            app = ${spec.app}, shells = ${JSON.stringify(Rows.shellsOf(spec))}
          where id = ${runId} and status = 'planning' returning id`;

              if (updated.length === 0) return false;
              yield* sql`insert into run_plans (run_id, plan, provenance) values (${runId}, ${JSON.stringify(spec)}, ${pool})
          on conflict do update set plan = excluded.plan, provenance = excluded.provenance`;

              for (const [position, step] of spec.steps.entries()) {
                yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
            values (${runId}, ${step.name}, ${step.kind}, 'pending', ${JSON.stringify(step)}, ${position}, ${Telemetry.spanId()})
            on conflict do nothing`;
              }

              yield* Rows.forgetJobs(runId, "plan");

              return true;
            }),
          ),
        );

        if (!stored) return null;
        yield* rootDerivations(run, [
          ...spec.steps.flatMap((s) =>
            s.build?.drv === undefined || s.build.drv === null ? [] : [s.build.drv],
          ),
          ...Object.values(spec.derivations ?? {}).flatMap((d) => (d === null ? [] : [d.drv])),
        ]);
        yield* status(
          run,
          "calder",
          "pending",
          `${spec.steps.filter((s) => s.kind !== "output").length} steps`,
        );
        yield* Effect.forEach(
          spec.steps.filter((s) => s.kind !== "output"),
          (s) => status(run, `calder/${s.name}`, "pending", "waiting"),
          {
            concurrency: 4,
            discard: true,
          },
        );
        yield* publishRun(runId);

        return spec;
      }).pipe(
        // Gitea failing past its retries, for example: the run still ends, and the merge queue stops waiting for it.
        Effect.catchDefect((defect) =>
          Effect.gen(function* () {
            yield* Effect.logError(`planning ${runId} failed`, defect);
            const run = yield* db(Rows.loadRun(runId));

            if (run === undefined) return null;

            return yield* unplanned(
              run,
              `Calder could not plan the run: ${defect instanceof Error ? defect.message : String(defect)}`,
              "Died",
            );
          }),
        ),
        Effect.catchCause((cause) => Effect.logError("plan failed", cause).pipe(Effect.as(null))),
      );

    /**
     * The run's plan. A worker that was killed or exited without a result says nothing of the revision, so
     * the run plans once more, from the start: it reads the run anew and waits for a plan slot like any other.
     */
    const plan = (runId: string) =>
      Effect.gen(function* () {
        let planned = yield* planOnce(runId);

        while (planned === "again") planned = yield* planOnce(runId);
        live.finish(runId, "plan");

        return planned;
      });

    // ------------------------------------------------------------------------------------------- step

    const outcomeOf = (row: Rows.StepRow): Outcome => {
      switch (row.status) {
        case "passed":
        case "reused":
          return { _tag: "Passed", value: row.value === null ? null : JSON.parse(row.value) };
        case "failed":
          return {
            _tag: "Failed",
            error: row.error_json === null ? null : JSON.parse(row.error_json),
          };
        case "died":
          return { _tag: "Died", message: row.error_message ?? "" };
        case "blocked":
        case "cancelled":
        case "pending":
        case "queued":
        case "running":
        case "skipped":
          return { _tag: "Blocked" };
      }
    };

    interface Settled {
      readonly status: Domain.StepStatus;
      readonly value?: unknown;
      readonly outputs?: Record<string, string>;
      readonly key?: string | null;
      readonly reusedFrom?: string | null;
      readonly error?: {
        readonly tag: string;
        readonly message: string;
        readonly json: unknown;
      } | null;
      readonly usage?: Usage;
      readonly tests?: ReadonlyArray<HeardTest>;
      readonly attempts?: number;
      readonly files?: { readonly total: number; readonly ran: number; readonly flaky: number };
      /** A setup no task asked for. */
      readonly unneeded?: boolean;
    }

    const describe = (s: Settled, row: Rows.StepRow): [StatusState, string] => {
      const took = row.started_at === null ? "" : ` in ${duration(Date.now() - row.started_at)}`;

      switch (s.status) {
        case "passed":
          return ["success", `passed${took}`];
        case "reused":
          return [
            "success",
            row.kind === "build"
              ? "already built"
              : s.files?.total === 0
                ? "no files to check"
                : row.kind !== "setup"
                  ? "reused an identical result"
                  : s.unneeded === true
                    ? "not needed: no task that starts from it ran"
                    : "already set up",
          ];
        case "failed":
          return ["failure", s.error?.message.split("\n")[0] ?? "failed"];
        case "died":
          return ["error", s.error?.message.split("\n")[0] ?? "died"];
        case "blocked":
          return ["failure", "blocked by a failed step"];
        case "skipped":
          return ["warning", `skipped: ${s.error?.message.split("\n")[0] ?? ""}`];
        case "cancelled":
        case "pending":
        case "queued":
        case "running":
          return ["error", s.status];
      }
    };

    /** Outputs stay in the store while a run inside retention or a reusable result names them (`Outputs.sweep`). */
    const keep = (outputs: Record<string, string> | undefined) =>
      Effect.forEach(
        Object.values(outputs ?? {}),
        (path) =>
          Outputs.root(config.stateDir, path).pipe(
            Effect.provideService(Exec.SpawnerTag, spawner),
            Effect.catch((e) =>
              Effect.logWarning(`could not keep ${path} from the garbage collector`, e),
            ),
          ),
        { discard: true },
      );

    /**
     * A deploy that didn't deploy keeps the builds it reads for a later run (Outputs `holdDeploy`), and one that deployed
     * drops what its step kept from this run or older ones. Once the same step of a newer run held the lease, nothing
     * deploys this run's builds. Another branch's deploys and pull requests' previews keep nothing.
     */
    const keepForDeploy = (run: Rows.RunRow, row: Rows.StepRow, status: Domain.StepStatus) =>
      Effect.gen(function* () {
        const spec = Rows.spec(row);

        if (!Rows.deploys(spec) || poolOf(run) !== "default-branch") return;

        const pinnedByCache = (spec.deploy ?? null) !== null;

        if (Rows.succeeded(status) || pinnedByCache)
          return yield* Outputs.releaseDeploy(config.stateDir, run.project, row.name, run.number);

        const lease = leaseKeyOf(run, Rows.leased(spec.task) ? spec.task!.lease : undefined);

        const [newest] = yield* db(
          sql<{
            run: number;
          }>`select run from lease_steps where project = ${lease} and step = ${row.name}`,
        );

        if (newest !== undefined && newest.run > run.number) return;
        const steps = new Map((yield* db(Rows.loadSteps(run.id))).map((s) => [s.name, s]));

        const built = spec.needs.flatMap((name) => {
          const dep = steps.get(name);

          const out: unknown =
            dep?.kind === "build" && Rows.succeeded(dep.status)
              ? JSON.parse(dep.value ?? "null")
              : null;

          return typeof out === "string" ? [out] : [];
        });

        if (built.length > 0)
          yield* Outputs.holdDeploy(config.stateDir, run.project, row.name, run.number, built).pipe(
            Effect.provideService(Exec.SpawnerTag, spawner),
          );
      }).pipe(
        Effect.catch((e) =>
          Effect.logWarning(
            `could not keep what ${run.id}'s ${row.name} deploys from the garbage collector`,
            e,
          ),
        ),
      );

    /**
     * Ends a step with `s`. Its outputs are rooted before any row names them, so a controller that dies in
     * between leaves no row whose outputs the nightly collection may delete. `recorded` runs once the
     * step's result is written, before Gitea hears of it: it lets go of the step's keys, which other runs
     * wait for and then look up (InFlight `claim`).
     */
    const settle = (
      run: Rows.RunRow,
      stale: Rows.StepRow,
      s: Settled,
      recorded: Effect.Effect<void> = Effect.void,
    ) =>
      Effect.gen(function* () {
        // A step that ends cancelled before it reattached the worker a restart left it, such as one whose run
        // was superseded while it waited for its setups, still takes a deploy's or an action's result.
        if (s.status === "cancelled") yield* finishAdopted(run, stale.name);

        // The step's row changed while it ran (started_at, attempts); read it again.
        const row = (yield* db(Rows.loadStep(run.id, stale.name))) ?? stale;
        const now = Date.now();
        const failed = s.status === "failed" || s.status === "died";

        // A timeout or a worker that died leaves no trace in the output itself.
        if (failed && s.error)
          yield* logTo(
            run,
            row.name,
            row.span_id,
            null,
          )({ _tag: "Log", stream: "calder", text: s.error.message, timestamp: now });
        const excerpt = failed ? live.excerpt(run.id, row.name) : null;
        const tests = Tests.outcomes(s.tests ?? []);
        const counts = tests.length > 0 ? Tests.count(tests) : null;

        const outcome =
          row.kind === "task" && (s.status === "passed" || s.status === "failed") && s.key
            ? { key: s.key, status: s.status }
            : null;

        // A task that never reuses depends on more than its key, so another outcome for its key says nothing.
        const [contradicts] =
          outcome === null || Rows.spec(row).neverReuse
            ? []
            : yield* db(sql<{ run_id: string }>`select run_id from results
        where key = ${outcome.key} and status != ${outcome.status} and run_id != ${run.id} and ${ofProject(run.project)}
        order by created_at desc limit 1`);

        // Outputs are rooted before rows name them, under `rooting`, which the output sweep waits for.
        const applied = yield* Outputs.rooting.withPermits(1)(
          Effect.gen(function* () {
            yield* keep(s.outputs);

            // The step's row and its result commit together: a passed step whose result went missing would leave
            // other runs nothing to reuse. Only a row that hasn't ended takes an outcome.
            return yield* db(
              sql.withTransaction(
                Effect.gen(function* () {
                  const updated = yield* sql`update steps set
        status = ${s.status},
        finished_at = ${now},
        value = ${s.value === undefined ? null : JSON.stringify(s.value)},
        outputs = ${s.outputs === undefined ? null : JSON.stringify(s.outputs)},
        key = coalesce(${s.key ?? null}, key),
        reused_from = ${s.reusedFrom ?? null},
        error_tag = ${s.error?.tag ?? null},
        error_message = ${s.error?.message ?? null},
        error_json = ${s.error === undefined || s.error === null ? null : JSON.stringify(s.error.json)},
        excerpt = ${excerpt},
        cpu_seconds = ${s.usage?.cpuSeconds ?? null},
        memory_peak = ${s.usage?.memoryPeakBytes ?? null},
        attempts = max(attempts, ${s.attempts ?? 0}),
        tests_passed = ${counts?.passed ?? null},
        tests_failed = ${counts?.failed ?? null},
        tests_skipped = ${counts?.skipped ?? null},
        tests_flaky = ${counts?.flaky ?? null},
        files_total = ${s.files?.total ?? null},
        files_ran = ${s.files?.ran ?? null},
        files_flaky = ${s.files?.flaky ?? null},
        contradicts = ${contradicts?.run_id ?? null}
        where run_id = ${run.id} and name = ${row.name} and status in ('pending', 'queued', 'running')
        returning name`;

                  if (updated.length === 0) return false;

                  if (Rows.succeeded(s.status) && Object.keys(s.outputs ?? {}).length > 0)
                    yield* Outputs.kept(
                      run,
                      poolOf(run),
                      row.name,
                      s.outputs!,
                      Rows.spec(row).task?.keepOutputs,
                    );

                  if (outcome !== null)
                    yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status, provenance)
          values (${outcome.key}, ${run.id}, ${row.name}, ${run.trust}, ${JSON.stringify(s.value ?? null)}, ${JSON.stringify(s.outputs ?? {})}, ${now},
            ${outcome.status}, ${poolOf(run)})`;

                  // The results its jobs reported, which a restart would otherwise take again.
                  yield* Rows.forgetJobs(run.id, { step: row.name });

                  // What Gitea hears is queued with what it reports (Statuses.ts).
                  if (row.kind !== "output") {
                    const [state, description] = describe(s, row);
                    yield* status(run, `calder/${row.name}`, state, description);
                  }

                  if (failed) {
                    const { failing, left } = failingSoFar(yield* Rows.loadSteps(run.id));
                    const notSuperseded = (yield* Rows.loadRun(run.id))?.status === "running";

                    if (left > 0 && notSuperseded)
                      yield* status(
                        run,
                        "calder",
                        "failure",
                        `failed: ${failing.join(", ")}; ${left} steps left`,
                      );
                  }

                  return true;
                }),
              ),
            );
          }),
        );

        // Another outcome came first, such as the cancel a run's end gives what never settled: it stands.
        if (!applied) return (yield* db(Rows.loadStep(run.id, row.name)))?.status ?? s.status;

        yield* recorded;

        if (counts !== null) {
          const stored = yield* db(Tests.kept(run.project, tests));
          yield* db(
            Rows.inChunks(stored, (chunk) =>
              sql.withTransaction(
                Effect.forEach(
                  chunk,
                  (t) =>
                    sql`insert into tests (run_id, project, step, suite, name, file, status, duration_ms, message, created_at, superseded)
              values (${run.id}, ${run.project}, ${row.name}, ${t.suite}, ${t.name}, ${t.file}, ${t.status}, ${t.durationMs}, ${t.message}, ${now},
                ${t.superseded ? 1 : 0})`,
                  { discard: true },
                ),
              ),
            ),
          );
        }

        if (row.kind === "build" && typeof s.value === "string") {
          yield* Outputs.rootBuilt(config.stateDir, run.id, s.value).pipe(
            Effect.provideService(Exec.SpawnerTag, spawner),
            Effect.catch((e) =>
              Effect.logWarning(`could not keep ${s.value} from the garbage collector`, e),
            ),
          );
        }

        yield* keepForDeploy(run, row, s.status);

        // Workers of the step a restart left running that it settled without, such as an `each` task's
        // whose files all passed elsewhere since, are of no use. The run's evaluation runs as one build's
        // job and goes on for the others (`evaluation`); Jobs stops it if none takes it.
        yield* Effect.forEach(
          jobs
            .adopted()
            .filter(
              (a) =>
                a.spec._tag === "Step" &&
                a.spec.run.id === run.id &&
                a.spec.step === row.name &&
                a.spec.evaluate === undefined,
            ),
          (a) => jobs.abandon(a.id),
          { discard: true },
        );
        live.finish(run.id, row.name);
        yield* publishStep(run.id, row.name);

        if (row.started_at !== null || s.status === "reused") {
          yield* telemetry.exportSpan({
            traceId: run.trace_id,
            spanId: row.span_id,
            parentId: run.span_id,
            name: row.name,
            start: row.started_at ?? now,
            end: now,
            error: failed,
            attributes: {
              "calder.project": run.project,
              "calder.run": run.id,
              "calder.step": row.name,
              "calder.kind": row.kind,
              "calder.status": s.status,
              ...(s.key ? { "calder.key": s.key } : {}),
            },
          });
        }

        return s.status;
      });

    const fromResult = (result: JobResult, usage: Usage, extra: Partial<Settled> = {}): Settled => {
      switch (result._tag) {
        case "Passed":
          return {
            status: "passed",
            value: result.value,
            outputs: result.outputs,
            key: result.key,
            usage,
            ...extra,
          };
        case "Failed":
          return {
            status: "failed",
            error: { tag: result.tag, message: result.message, json: result.error },
            key: result.key,
            ...(result.outputs === undefined ? {} : { outputs: result.outputs }),
            usage,
            ...extra,
          };
        case "Died":
        case "Lost":
          return {
            status: "died",
            error: { tag: "Died", message: result.message, json: null },
            usage,
            ...extra,
          };
        case "Skipped":
          return {
            status: "skipped",
            error: {
              tag: result.byTask === true ? Rows.skippedByTask : "Skipped",
              message: result.reason,
              json: null,
            },
            usage,
            ...extra,
          };
        case "Evaluated":
        case "PlanFailed":
        case "Planned":
        case "Generated":
        case "Regenerated":
          return {
            status: "died",
            error: { tag: "Died", message: `unexpected ${result._tag}`, json: null },
            usage,
            ...extra,
          };
      }
    };

    /**
     * A step of another platform runs on an agent of it that runs its pool's jobs. A pull request's needs one
     * that runs pull requests' jobs in its host's sandbox (`calder agent --units`), like this host's: an agent
     * that runs its workers itself does so as one user, without the egress allowlist, private network and
     * private /tmp. A trusted run's waits for an agent of the platform, which a sleeping one's host is woken
     * for. One of another branch than the default one doesn't when those it knows take no trusted jobs, as m1
     * takes only the default branch's, whose jobs run as Hauke's user there; the default branch's always
     * waits, as while an agent still runs with its old pools.
     */
    const refuses = (run: Rows.RunRow, name: string, platform: string | null) => {
      if (platform === null || platform === config.system) return false;

      // A worker of the step a restart left running goes on, though its agent may not have connected yet.
      if (
        jobs
          .adopted()
          .some((a) => a.spec._tag === "Step" && a.spec.run.id === run.id && a.spec.step === name)
      )
        return false;
      const pool = poolOf(run);

      // As Agents `takes` places it, but for a job without a secret, which a portable-only agent of its platform
      // takes too: here it counts only beside a plain agent of it that runs the pool, as for a job that is too
      // large (`outgrows`). One of another compatibility version takes none at all.
      const theirs = agents
        .usage()
        .filter((a) => a.platform === platform && a.current && !a.evaluator && !a.portableOnly);

      return (
        (sandboxed(pool) || (pool === "trusted" && theirs.length > 0)) &&
        !theirs.some((a) => a.pools.includes(pool))
      );
    };

    /** Whether the agent is known to run on another host than this one. */
    const elsewhere = (agent: string) => {
      const host = agents.usage().find((a) => a.name === agent)?.host ?? null;

      return host !== null && host !== hostname();
    };

    /**
     * How a step `refuses` settles, or null when it goes on. Until agents had `RefuseAfterStart` to connect
     * again, a step it would refuse waits for an agent of its platform, and is cancelled if its run is
     * cancelled or superseded meanwhile.
     */
    const refusal = (
      run: Rows.RunRow,
      name: string,
      platform: string | null,
    ): Effect.Effect<Settled | null> =>
      Effect.gen(function* () {
        const waits = () => refuses(run, name, platform) && Date.now() < refuseFrom;

        if (waits()) {
          yield* waiting(run.id, name, `an agent of ${platform} to connect again after a restart`);

          const stopped = yield* Effect.raceFirst(
            Effect.gen(function* () {
              while (waits()) yield* Effect.sleep("1 second");

              return false;
            }),
            stopping(run).pipe(Effect.as(true)),
          );

          yield* waiting(run.id, name, null);

          if (stopped) return { status: "cancelled" };
        }

        return refuses(run, name, platform) ? agentsRefuse(run, platform) : null;
      });

    /** Agents that take load off this host: connected, current, and not only for evaluations. */
    const helpers = () => agents.usage().filter((a) => a.connected && a.current && !a.evaluator);

    /**
     * Whether an agent runs a job of `pool` that may run on the systems `to`, its own first: one that takes
     * little but other systems' tasks counts for none of the first, though it may take one (Agents `runsKind`).
     */
    const kin = (a: AgentUsage, pool: Pool, to: ReadonlyArray<string>) =>
      a.current &&
      !a.evaluator &&
      a.pools.includes(pool) &&
      (a.portableOnly ? to.slice(1) : to).includes(a.platform);

    /**
     * Agents of the job's kind that offer slots, whose host admits jobs and which hold the whole of its
     * expected peak (Agents `holdsWhole`): while there is one, the job goes to no smaller agent, nor runs here
     * when it is larger than this host's jobs may hold, or when it may run on another system an agent of which
     * on another host holds it (`place`). One that left for less than its grace still counts, as it does for
     * the jobs that wait for agents.
     */
    const holders = (
      memory: number | null,
      pool: Pool,
      to: ReadonlyArray<string>,
      /** How many ms after it left an agent counts too, for a job that waits that long for it. */
      within = 0,
    ) =>
      agents
        .usage()
        .filter(
          (a) =>
            (a.connected || a.graced || (a.leftAt !== null && Date.now() - a.leftAt < within)) &&
            kin(a, pool, to) &&
            a.slots > 0 &&
            a.refusing === null &&
            holdsWhole(a, memory),
        );

    const heldWhole = (memory: number | null, pool: Pool, to: ReadonlyArray<string>) =>
      holders(memory, pool, to).length > 0;

    /** Whether a job expected to hold `memory` bytes fits into what one of this host's jobs may hold. */
    const fitsHere = (memory: number | null) =>
      config.jobs.memory === undefined || memory === null || memory <= config.jobs.memory;

    /** Whether a job expected to hold `memory` bytes fits into what the agent's running jobs leave. */
    const roomFor = (a: AgentUsage, memory: number | null) =>
      a.first || (!a.stale && (a.room === null || reservation(a, memory) <= a.room));

    /** Agents that ran a setup of `deps` for the project's pool, newest last: they keep its prepared workspace. */
    const preparedOn = new Map<string, Array<string>>();
    const preparedKey = (run: Rows.RunRow, deps: string) => `${poolOf(run)}/${run.project}/${deps}`;

    const preferred = (run: Rows.RunRow, deps: string | null) =>
      deps === null ? [] : (preparedOn.get(preparedKey(run, deps)) ?? []);

    /** Records that `agent` holds the workspace of `deps` once a job that starts from it passed there. */
    const prepares = (run: Rows.RunRow, deps: string | null) => (agent: string) =>
      Effect.sync(() => {
        if (deps === null) return;
        const key = preparedKey(run, deps);
        const known = (preparedOn.get(key) ?? []).filter((a) => a !== agent);
        preparedOn.delete(key);
        // A Map keeps insertion order: the oldest keys go first once it holds too many.
        preparedOn.set(key, [...known, agent]);

        for (const old of preparedOn.keys()) {
          if (preparedOn.size <= 500) break;
          preparedOn.delete(old);
        }
      });

    /** How long a portable task waits here for an agent before it joins the agents' own queue (`place`). */
    const agentsFirst: Duration.Input = "20 minutes";

    /**
     * A portable task that usually takes this long stays off this host while an agent for it is around or left
     * less than `longPatience` ago: on 25 Dec a test part of 7 to 13 minutes reached its 45-minute limit here.
     */
    const longTask: Duration.Input = "5 minutes";
    const longPatience: Duration.Input = "30 minutes";

    /**
     * Where a job runs: here, or on an agent, whose workers fetch what local ones read from disk. A job
     * of another platform needs an agent of it. Other jobs go to a connected agent with a free slot that
     * runs their pool's jobs, which is there to take load off this host, unless they are to run `here`:
     * one of this platform, or of the other `systems` the task may run on. A job that waits here for a slot
     * may still go to such an agent once one has a free slot (`spill`). Without `offloads`, it waits here,
     * unless it is larger than this host's jobs may hold (Config `jobs.memory`) and a connected agent holds
     * the whole of it: then it waits for such an agent.
     *
     * One that may run on other systems gets no slot here while an agent of them on another host holds the
     * whole of it (`elsewhere`): it waits for that agent, and takes one here only once no such agent is left.
     * This host's own slots are for what only it runs, such as previews and deploys, and it is slow: from 20
     * to 24 Dec tasks took six times as long on srv-2 as on dev-hauke, and on 24 Dec three of five tests that
     * take seconds there ran into their timeouts here. From `until` on, which a job's placements after its
     * first keep (`placed`), it waits in the agents' own queue, whose oldest job an agent keeps room for,
     * until none of them is left (`gone`). `until` is null for a job that may run here at once: a critical
     * one, and the last attempt of one that agents lost. A `long` one (it usually takes `long` ms) never may: it
     * joins that queue at once, and waits for an agent that left up to `longPatience` ago. Which ones did is
     * unknown after a restart of the controller, so it waits for them to connect again (`refuseFrom`). A setup
     * another run's critical step waits for (`once`, `urgent`) waits no longer.
     * A step of a push to the default branch or of a release check, or that one waits for (`asRelease`), joins
     * that queue at once, since it goes before the others there (Slots `foremost`), and here it only gets what
     * that queue leaves.
     * One that runs on agents only (`agentsOnly`), such as a task that reaches hosts this host's egress proxy
     * doesn't admit (Task `reach`) or needs a toolchain only their hosts have (Task `offload: "always"`),
     * waits for one of them however long.
     */
    const place = (
      run: Rows.RunRow,
      info: RunInfo,
      platform: string | null,
      here = false,
      systems: ReadonlyArray<string> = [],
      offloads = true,
      memory: number | null = null,
      until: () => number | null = () => null,
      urgent?: Deferred.Deferred<void>,
      agentsOnly = false,
      long: number | null = null,
    ) => {
      const foreign = platform !== null && platform !== config.system;
      const spills = !foreign && !here && !agentsOnly;
      const pool = poolOf(run);
      const to = [config.system, ...systems];

      const able = helpers().filter((a) => kin(a, pool, to));
      const held = heldWhole(memory, pool, to);

      const offload =
        spills &&
        offloads &&
        able.some((a) => a.free > 0 && roomFor(a, memory) && (!held || holdsWhole(a, memory)));

      /** Whether it may wait for an agent on another host, connected or not yet past its grace. */
      const elsewhere = () =>
        until() !== null &&
        systems.length > 0 &&
        (urgent === undefined || !Deferred.isDoneUnsafe(urgent)) &&
        ((long !== null && Date.now() < refuseFrom) ||
          holders(memory, pool, to, long === null ? 0 : Duration.toMillis(longPatience)).some(
            (a) => a.platform !== config.system && a.host !== hostname(),
          ));

      const joins = () => Date.now() >= (until() ?? Infinity) && elsewhere();
      const joined = spills && !offload && joins();
      /** Whether it is larger than this host's jobs may hold, and an agent holds the whole of it. */
      const tooLarge = () => !fitsHere(memory) && heldWhole(memory, pool, to);
      const away = joined || (spills && !offload && tooLarge());
      const remote = foreign || offload || away || agentsOnly;
      const system = platform ?? config.system;

      const where = remote
        ? {
            ...info,
            flake: "",
            mirror: `${config.url.replace(/\/$/, "")}/git/${run.project}.git`,
            mirrors: {},
            pipelineDir: "",
            system,
          }
        : info;

      return {
        remote,
        offload,
        where,
        platform: remote ? system : platform,
        systems: offload || away || agentsOnly ? systems : [],
        memory,
        until,
        /** For one that waits for agents though it may run here: completes once none is left that it waits for. */
        gone: away
          ? Effect.sleep(spillEvery).pipe(
              Effect.repeat({ while: () => (joined && elsewhere()) || tooLarge() }),
              Effect.asVoid,
            )
          : undefined,
        spill:
          spills && !offload && !away
            ? {
                to,
                pool,
                signal: Deferred.makeUnsafe<void>(),
                memory,
                // An agent on this host would take no load off it. An older agent, which doesn't say its
                // host, counts as one elsewhere.
                // One too large for this host goes to the agent that holds it, also when that comes back only now.
                elsewhere: () => elsewhere() || tooLarge(),
                joins: () => joins() || tooLarge(),
                usual: long,
              }
            : undefined,
      };
    };

    type Placement = ReturnType<typeof place>;

    /** How often a job whose worker ended without a result runs before its step dies (`placed`). */
    const lostAttempts = 3;

    /** An offloaded job that no agent took, or whose last agent left (Jobs reports it `Lost` before it started). */
    const refused = (
      placement: Placement,
      r: { readonly result: JobResult; readonly startedAt: number | null },
    ) =>
      (placement.offload || placement.gone !== undefined) &&
      r.startedAt === null &&
      r.result._tag === "Lost";

    /**
     * Runs a job where `place` puts it. A job an agent lost, or whose worker exited on an agent without a
     * result, runs again, `lostAttempts` times in all. One that may run on other systems waits for an agent
     * then, until none is left (`place`), and for its last attempt here as well, as one of this system does
     * each time, where an agent that frees up may still take it: t3code-1961's knip, lost on tower, waited for
     * this host's slots alone for over 40 minutes. A job whose worker died on an agent (which can't always reach
     * this host), and a setup that failed on an agent it was only offloaded to, run once more here, if it
     * fits here; a long task goes to an agent again. A job whose worker exited here without a result runs once
     * more, on an agent if one has room, unless it holds a deploy lease: studienbuch-1852's runtime-ios and
     * runtime-android died so on srv-2, and their run failed. A job runs once more after a death in all, and ends at the next. One
     * that no agent took when it was offloaded never started, and waits here without counting. Each of them
     * waits as if since the first asked (Slots `since`).
     */
    const placed = <E, Q>(
      run: Rows.RunRow,
      row: Rows.StepRow,
      info: RunInfo,
      platform: string | null,
      shard: number | null,
      attempt: (placement: Placement, since: number) => Effect.Effect<Executed, E, Q>,
      options: {
        /** When the job this one retries first asked for a slot; now by default. */
        readonly since?: number;
        readonly setup?: boolean;
        readonly here?: boolean;
        readonly systems?: ReadonlyArray<string>;
        /** Completes once critical work waits for this shared setup (`once`). */
        readonly urgent?: Deferred.Deferred<void>;
        /** Runs on an agent only, never here (`place`). */
        readonly agents?: boolean;
      } = {},
    ) =>
      Effect.gen(function* () {
        const memory = yield* expectedMemory(run, row.name);
        // Every attempt keeps its place in the queues: the job waited its turn already.
        // After a restart too, by the step's own stamp.
        const since = options.since ?? row.queued_at ?? Date.now();

        // A part of a split task takes its own time, not the whole step's.
        const usual =
          (shard === null ? undefined : (yield* estimates.shards(run.project)).get(row.name)) ??
          (yield* estimates.steps(run.project)).get(row.name) ??
          0;

        const long =
          (options.systems ?? []).length > 0 && usual >= Duration.toMillis(longTask) ? usual : null;

        const critical = Rows.spec(row).critical === true;

        const until = () =>
          long !== null
            ? since
            : critical
              ? null
              : pushOfMain(run) || asRelease(run, row.name)
                ? since
                : since + Duration.toMillis(agentsFirst);

        const runs = (first: Placement) =>
          Effect.gen(function* () {
            let placement = first;
            let r = yield* attempt(placement, since);

            // An agent took it from the queue here: it runs there now. Or no agent took it when it was offloaded,
            // since others placed at the same moment took the free slots: it waits here, where an agent that frees
            // up may still take it. Running only here, t3code-1299's tasks waited up to 79 minutes for this host's
            // two slots while the agents stood idle.
            while ("spilled" in r || refused(placement, r)) {
              placement = place(
                run,
                info,
                platform,
                options.here,
                options.systems,
                "spilled" in r,
                memory,
                placement.until,
                options.urgent,
                options.agents,
                long,
              );
              r = yield* attempt(placement, since);
            }

            return { r, placement };
          });

        // A job the controller restarted in the middle of goes on from the attempt its step was at
        // (`attempts` counts a step's, not a shard's).
        let tries = Math.max(1, row.attempts);

        // Only a job that started has a log that needs to say why it runs again, and counts as an attempt.
        const again = (r: Executed, text: string) =>
          r.startedAt === null
            ? Effect.void
            : logTo(
                run,
                row.name,
                row.span_id,
                shard,
              )({ _tag: "Log", stream: "calder", text, timestamp: Date.now() }).pipe(
                Effect.andThen(
                  db(sql`update steps set attempts = max(attempts, ${tries})
                  where run_id = ${run.id} and name = ${row.name} and status in ('pending', 'queued', 'running')`),
                ),
                Effect.andThen(publishStep(run.id, row.name)),
              );

        let { r, placement } = yield* runs(
          place(
            run,
            info,
            platform,
            options.here,
            options.systems,
            true,
            memory,
            until,
            options.urgent,
            options.agents,
            long,
          ),
        );

        // Whether the job ran again after it died (`there` or `exited`), which it does once: the next death ends
        // it, and so does a loss, unless it is a long one, whose retry went to an agent. Resumed after a restart,
        // it can't tell a death's retry from a loss's, so only a death ends it then, and a loss keeps its budget.
        let once = false;
        const resumed = tries > 1;
        // A task that holds a deploy lease may have deployed before its worker exited.
        const leased = (Rows.spec(row).task?.lease ?? false) !== false;

        while (!stopped(r)) {
          const { result } = r;

          if (
            (result._tag === "Died" && (once || resumed)) ||
            (result._tag === "Lost" && once && long === null)
          )
            return {
              ...r,
              result: {
                ...result,
                message: `${result.message} (attempt ${tries} of ${tries})`,
              },
            };

          if (result._tag === "Lost") {
            if (tries >= lostAttempts)
              return {
                ...r,
                result: { ...result, message: `${result.message} (attempt ${tries} of ${tries})` },
              };
            tries++;
            yield* again(
              r,
              `${result.message}, so it runs again (attempt ${tries} of ${lostAttempts})`,
            );
            ({ r, placement } = yield* runs(
              place(
                run,
                info,
                platform,
                options.here,
                options.systems,
                false,
                memory,
                // For an agent, since the one that lost it is mostly back within seconds, as one that restarts is.
                // The last attempt may run here at once, so an agent that keeps losing it can't end it, and a
                // critical one that isn't long always may.
                long !== null || (tries < lostAttempts && !critical) ? () => since : undefined,
                options.urgent,
                options.agents,
                long,
              ),
            ));
            continue;
          }

          // Only this host's own workers exit so (Jobs), even one adopted after a restart.
          const local = result._tag === "Died" && result.exited === true;
          const exited = local && !leased;

          // A long one would run into its timeout here, so it goes to an agent again.
          const stays = !exited && (long === null || result._tag === "Failed");

          // One larger than this host's jobs may hold would only swap here, and one for agents only can't run here.
          const there =
            ((placement.remote && result._tag === "Died" && !local) ||
              (options.setup === true &&
                (placement.offload || placement.gone !== undefined) &&
                result._tag === "Failed")) &&
            (!stays || fitsHere(memory)) &&
            options.agents !== true;

          if (once || (!exited && !there)) return r;
          once = true;
          tries++;

          yield* again(
            r,
            `${exited ? result.message : `on the agent: ${result.message.split("\n")[0]}`}, so it runs again${stays ? " here" : ", on an agent if one has room"} (attempt ${tries} of ${tries})`,
          );
          ({ r, placement } = yield* runs(
            stays
              ? place(run, info, platform, true, [], true, memory)
              : place(
                  run,
                  info,
                  platform,
                  options.here,
                  options.systems,
                  true,
                  memory,
                  placement.until,
                  options.urgent,
                  false,
                  long,
                ),
          ));
        }

        return r;
      });

    const agentsRefuse = (run: Rows.RunRow, platform: string | null): Settled => ({
      status: "died",
      error: {
        tag: "Died",
        message: sandboxed(poolOf(run))
          ? `${platform} steps of pull requests need an agent that sandboxes them, and none of ${platform} does`
          : `no agent of ${platform} takes jobs of the ${poolOf(run)} pool, which this ${Event.describe(JSON.parse(run.event) as Domain.Event)} runs in`,
        json: null,
      },
    });

    type Executed = Effect.Success<ReturnType<typeof execute>>;

    /** A job that never ran to a result: its run was cancelled, or replaced before the job started. */
    const stopped = (r: object) => "cancelled" in r || "withdrawn" in r;

    /**
     * Each setup that runs for several runs (`once`): its outcome, its claim's raise (Slots `raised`), whether
     * critical work waits for it (`urgent`), and its run.
     */
    const preparing = new Map<
      string,
      {
        readonly done: Deferred.Deferred<Option.Option<Executed>>;
        readonly raised: Deferred.Deferred<void>;
        readonly urgent: Deferred.Deferred<void>;
        /** The step whose jobs run it, as `<run>\0<step>`. */
        readonly by: string;
        readonly run: string;
      }
    >();

    /**
     * Runs a setup once for concurrent runs that need the same prepared workspace: the others wait and
     * reuse it, or try themselves if it didn't pass. One that isn't background work raises the job it
     * waits for, and says whose it is. A critical one, such as a preview's, keeps it from waiting for an
     * agent elsewhere (`place`).
     */
    const once = <E, R>(
      key: string,
      run: Rows.RunRow,
      name: string,
      critical: boolean,
      setup: (
        raised: Deferred.Deferred<void>,
        urgent: Deferred.Deferred<void>,
      ) => Effect.Effect<Executed, E, R>,
    ): Effect.Effect<{ readonly executed: Executed; readonly reused: boolean }, E, R> =>
      Effect.suspend(() => {
        const running = preparing.get(key);

        if (running !== undefined) {
          if (!backgroundOf(run)) Deferred.doneUnsafe(running.raised, Effect.void);

          if (critical) Deferred.doneUnsafe(running.urgent, Effect.void);

          return waiting(run.id, name, `${running.run}'s setup of the same dependencies`).pipe(
            Effect.andThen(awaiting(run, [running.by], depending(Deferred.await(running.done)))),
            Effect.tap(() => waiting(run.id, name, null)),
            Effect.flatMap(
              Option.match({
                onNone: () => once(key, run, name, critical, setup),
                onSome: (executed) => Effect.succeed({ executed, reused: true }),
              }),
            ),
          );
        }

        const entry = {
          done: Deferred.makeUnsafe<Option.Option<Executed>>(),
          raised: Deferred.makeUnsafe<void>(),
          urgent: Deferred.makeUnsafe<void>(),
          run: run.id,
          by: `${run.id}\0${name}`,
        };

        preparing.set(key, entry);

        return setup(entry.raised, entry.urgent).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              preparing.delete(key);

              const passed =
                Exit.isSuccess(exit) && !stopped(exit.value) && exit.value.result._tag === "Passed";

              return Deferred.succeed(entry.done, passed ? Option.some(exit.value) : Option.none());
            }),
          ),
          Effect.map((executed) => ({ executed, reused: false })),
        );
      });

    /**
     * How many jobs of each step run, by `<run>\0<step>`. A step shows running only while one does, and
     * queued once the last one ended until another starts or the step settles: t3code-1961's knip showed
     * running for 42 minutes while its second attempt waited for a slot.
     */
    const runningJobs = new Map<string, number>();

    /** Whether a step's row hasn't ended, for work that may outlive it (StepLog `logTo`'s `runs`). */
    const stepRuns = (runId: string, name: string) =>
      Effect.map(
        db(
          sql<{
            status: Domain.StepStatus;
          }>`select status from steps where run_id = ${runId} and name = ${name}`,
        ),
        ([row]) => row !== undefined && !Rows.terminal(row.status),
      );

    /** How many test reports this controller has heard: each event is one, whatever build its worker is. */
    let reports = 0;

    /** What a step's job reports: its log, and the test results and attempts its outcome reads. */
    const heard =
      (
        run: Rows.RunRow,
        row: Rows.StepRow,
        shard: number | null,
        collect: {
          tests: Array<HeardTest>;
          attempts: number;
        },
        runs?: Effect.Effect<boolean>,
      ) =>
      (event: JobEvent) =>
        Effect.gen(function* () {
          yield* logTo(run, row.name, row.span_id, shard, runs)(event);

          if (event._tag === "Tests") {
            const report = ++reports;
            collect.tests.push(...event.results.map((t) => ({ ...t, report })));
          }

          if (event._tag === "Attempt")
            collect.attempts = Math.max(collect.attempts, event.attempt);

          if (event._tag === "Activity" && event.activity.end !== null) {
            yield* telemetry.exportSpan({
              traceId: run.trace_id,
              spanId: Telemetry.spanId(),
              parentId: row.span_id,
              name: `nix ${event.activity.type} ${event.activity.drv?.replace(/^\/nix\/store\/[a-z0-9]{32}-/, "") ?? event.activity.text}`,
              start: event.activity.start,
              end: event.activity.end,
              error: event.activity.failed,
              attributes: {
                "calder.project": run.project,
                "nix.activity": event.activity.type,
                ...(event.activity.drv ? { "nix.drv": event.activity.drv } : {}),
              },
            });
          }
        });

    /**
     * Runs a job in a slot unless the run is cancelled first. Tasks get their workspace only once they
     * hold a slot, so waiting tasks don't each claim (and warm up) a workspace. Actions are never cut short.
     */
    const execute = (
      run: Rows.RunRow,
      row: Rows.StepRow,
      job: (workspace: string | null) => Job,
      options: {
        readonly slots: Slots.Slots;
        /** What the slots are, for the reason a step waits, such as `a task slot`. */
        readonly what: string;
        /** Expected run time in ms, which orders the slot's queue. */
        readonly expected: number;
        readonly action: boolean;
        readonly shard: number | null;
        readonly workspace: boolean;
        readonly platform?: string | null;
        /** Runs on an agent, of `platform` or of this host's. */
        readonly remote?: boolean;
        /** Runs on an agent of this host's platform only if one has a free slot when the job starts. */
        readonly offload?: boolean;
        /** Other systems whose agents may take the offloaded job (Jobs `systems`). */
        readonly systems?: ReadonlyArray<string>;
        /** While it waits here for a slot, an agent may take it instead (Slots `spill`). */
        readonly spill?:
          | (NonNullable<Slots.Claim["spill"]> & {
              /** What a task that shouldn't run here usually takes, in ms (`longTask`); null for others. */
              readonly usual: number | null;
            })
          | undefined;
        /** Completes once no agent may take the job any more: one that still waits for one comes back (`place`). */
        readonly gone?: Effect.Effect<void> | undefined;
        /** Bytes the job is expected to hold at most, which an agent keeps room for (Agents `reservation`). */
        readonly memory?: number | null;
        /** Agents that go first among those that may take it, such as the one with its prepared workspace. */
        readonly prefer?: ReadonlyArray<string>;
        /** Hears the agent that ran it once it passed there, which then holds its prepared workspace. */
        readonly prepared?: (agent: string) => Effect.Effect<void>;
        /** When the step's job first asked for a slot, for a retry (Slots `since`). */
        readonly since?: number;
        /** Completes once another run's work waits for this background run's job (Slots `raised`). */
        readonly raised?: Deferred.Deferred<void>;
        /** Completing it takes the job out of the queue if it hasn't started; a started job runs on. */
        readonly withdraw?: Deferred.Deferred<void>;
        /**
         * Whether a started build or deploy of a superseded run should stop now, asked when the run is
         * superseded and every 30 s after. Other started jobs stop at once, freeing their slots, and a deploy
         * then stops only before its point of no return.
         */
        readonly stops?: Effect.Effect<boolean>;
        /** Marks the key, such as the derivation a build builds, as in flight while the job runs, once it started. */
        readonly flies?: string;
        /** The pool when it isn't the run's, such as a preview's trusted job in a pull-request run. */
        readonly pool?: Pool;
        /** Whether the job is on a deploy's or preview's critical path, when the step's own spec doesn't say. */
        readonly critical?: boolean;
        /** A deploy, which starts whatever this host's memory (Slots `Claim.deploy`). */
        readonly deploy?: boolean;
        /** Evaluates the project's flake, in the larger pull-request unit where the project asks for it (Jobs `large`). */
        readonly evaluates?: boolean;
        /** A build evaluation for an agent that evaluates (Jobs `evaluation`). */
        readonly evaluation?: boolean;
        /** A deploy of this host, for the agent that deploys it (Jobs `host`). */
        readonly host?: string;
        /** A build of this derivation on an agent of `platform` that builds (Jobs `build`). */
        readonly build?: string;
        /** Hosts the job reaches through its agent's egress proxy (Jobs `reach`). */
        readonly reach?: ReadonlyArray<string>;
        /** Memory of an agent's the job holds while it runs, once it fits there (Agents `hold`). */
        readonly reserve?: { readonly agent: string; readonly memory: number };
      },
      collect: {
        tests: Array<HeardTest>;
        attempts: number;
      },
    ) =>
      Effect.gen(function* () {
        // A run's evaluation runs as one build's job, and goes on once that build settled (`reported`): its
        // lines then leave the build's live log finished.
        const evaluating = options.evaluates === true || options.evaluation === true;
        const runs = evaluating ? stepRuns(run.id, row.name) : undefined;
        const hear = heard(run, row, options.shard, collect, runs);
        let nix: string | undefined;

        const onEvent = (event: JobEvent) =>
          event._tag === "Nix" ? Effect.sync(() => void (nix = event.version)) : hear(event);

        /** Keeps the Nix version the job said it ran with, as its agent's or, without one, this host's. */
        const ranOn = (agent: string | undefined) =>
          Effect.suspend(() => {
            if (nix === undefined) return Effect.void;

            if (agent === undefined) {
              ranHere = nix;

              return Effect.void;
            }

            return db(sql`insert into agent_nix (agent, version) values (${agent}, ${nix})
              on conflict (agent) do update set version = excluded.version`);
          });

        const deploys = Rows.deploys(Rows.spec(row));
        // The point of no return of a deploy's latest new job. An adopted job has none: its worker may have
        // passed it before the restart, so it finishes.
        let gate: Gate.Gate | undefined;

        // Marked once however often the step starts, as when an adopted worker never started its job.
        let landed: Effect.Effect<void> | null = null;
        const at = `${run.id}\0${row.name}`;
        let live = false;

        const ended = Effect.suspend(() => {
          if (!live) return Effect.void;
          live = false;
          const left = (runningJobs.get(at) ?? 1) - 1;

          if (left > 0) {
            runningJobs.set(at, left);

            return Effect.void;
          }

          runningJobs.delete(at);

          return db(
            sql`update steps set status = 'queued' where run_id = ${run.id} and name = ${row.name} and status = 'running'`,
          ).pipe(Effect.andThen(publishStep(run.id, row.name)));
        });

        const started = Effect.gen(function* () {
          if (!live) {
            live = true;
            runningJobs.set(at, (runningJobs.get(at) ?? 0) + 1);
          }

          if (options.flies !== undefined && landed === null)
            landed = yield* builds.mark([options.flies]);

          // Only a step that hasn't ended runs: an outcome that came first, such as a cancel, stands.
          const running =
            yield* db(sql`update steps set status = 'running', started_at = coalesce(started_at, ${Date.now()}), attempts = max(attempts, 1),
          waiting = null where run_id = ${run.id} and name = ${row.name} and status in ('pending', 'queued', 'running')
          returning name`);

          if (running.length === 0) return;
          yield* publishStep(run.id, row.name);
          yield* status(run, `calder/${row.name}`, "pending", "running");
        });

        let startedAt: number | null = null;

        // A build evaluation is no job of the step's own, which its timeout bounds. An agent's has
        // its own, so a hung one frees the agent for the evaluations behind it.
        const timeout =
          options.evaluation === true
            ? Duration.toMillis(evaluationTimeout)
            : options.evaluates === true
              ? undefined
              : Rows.spec(row).timeout;

        // A worker that ran on while the controller restarted already holds its slot and workspace. A
        // build's step may hold its derivation while the run's evaluation still runs as its job (`reported`).
        const adopted = jobs
          .adopted()
          .find(
            (a) =>
              a.spec._tag === "Step" &&
              a.spec.run.id === run.id &&
              a.spec.step === row.name &&
              (a.spec.shard?.index ?? null) === options.shard &&
              (a.spec.evaluate !== undefined) === evaluating,
          );

        // An adopted job's reserve is held from the controller's start until the job settles. An action
        // finishes what it started, as in `jobs.run`.
        const reattached =
          adopted === undefined
            ? undefined
            : Effect.gen(function* () {
                startedAt = adopted.startedAt;
                yield* started;

                const done = yield* jobs.reattach(adopted.id, onEvent, timeout, options.action);

                // Its worker never started the job, so a new one runs it.
                if (done.result === notStarted) {
                  startedAt = null;

                  // Superseded meanwhile, when the race below took it for a started deploy that finishes.
                  if (!options.action && Deferred.isDoneUnsafe(supersedeSignal(run.id)))
                    return withdrawn;

                  return yield* fresh;
                }

                yield* ranOn(adopted.placement?.agent);

                if (adopted.placement !== null && done.result._tag === "Passed")
                  yield* options.prepared?.(adopted.placement.agent) ?? Effect.void;

                return { ...done, startedAt: adopted.startedAt, pool: adopted.pool, nix };
              });

        const pool = options.pool ?? poolOf(run);

        const running = Effect.scoped(
          Effect.gen(function* () {
            // A slot that went to the job just as its run was superseded or cancelled: it never starts, and the
            // race below settles it as withdrawn or cancelled, giving the slot back.
            if (
              !options.action &&
              (Deferred.isDoneUnsafe(supersedeSignal(run.id)) ||
                Deferred.isDoneUnsafe(cancelSignal(run.id)))
            ) {
              return yield* Effect.never;
            }

            // An agent's job gets its slot from the agent that takes it (Agents `run`'s `workspaces`).
            const ws =
              options.workspace && options.remote !== true
                ? yield* workspace(pool, run.project)
                : null;

            // Once it has its slot, so a build that waits for one holds none of the agent's room meanwhile.
            // While it waits for the room, other builds take its slot (`aside`).
            const reserve = options.reserve;

            if (reserve !== undefined)
              yield* options.slots.aside(claim, (park, build) =>
                agents.hold(reserve.agent, reserve.memory, {
                  build,
                  label: `${run.id} ${row.name}`,
                  onWaiting: (reason) => Effect.andThen(park, waiting(run.id, row.name, reason)),
                }),
              );
            let agent: string | undefined;

            // A new job of the step's shard takes the place of the ones before, such as one an agent lost:
            // what they reported counts no more.
            yield* db(Rows.forgetJobs(run.id, { step: row.name, shard: options.shard }));

            gate = deploys ? Gate.make() : undefined;

            const done = yield* jobs.run(job(ws), {
              pool,
              onEvent,
              ...(gate === undefined ? {} : { gate }),
              reserved: options.slots.reservation(claim),
              // A job that waits for an agent, or that none takes, stays queued.
              onStart: Effect.suspend(() => {
                startedAt = Date.now();

                // One that could have gone to an agent says so, as one on an agent names it (Jobs).
                return (options.spill?.to.length ?? 0) > 1
                  ? Effect.andThen(
                      onEvent({
                        _tag: "Log",
                        stream: "calder",
                        text: `running on ${config.host}, the controller's host${
                          typeof options.spill?.usual === "number"
                            ? `, where it may take much longer than its usual ${Math.round(options.spill.usual / 60_000)} minutes`
                            : ""
                        }`,
                        timestamp: startedAt,
                      }),
                      started,
                    )
                  : started;
              }),
              uninterruptible: options.action,
              platform: options.platform ?? null,
              large: options.evaluates === true && largeEvaluations(run),
              agent: options.remote === true,
              ...(options.workspace && options.remote === true
                ? { workspaces: join(pool, run.project) }
                : {}),
              offload: options.offload === true,
              systems: options.systems ?? [],
              evaluation: options.evaluation === true,
              ...(options.host === undefined ? {} : { host: options.host }),
              ...(options.build === undefined ? {} : { build: options.build }),
              ...((options.reach?.length ?? 0) === 0 ? {} : { reach: options.reach }),
              memory: options.memory ?? null,
              prefer: options.prefer ?? [],
              rank: claim,
              ...(options.gone === undefined ? {} : { withdraw: options.gone }),
              onAgent: (name) => Effect.sync(() => (agent = name)),
              adoptable: true,
              // What would repeat what it did if it ran again.
              keepsResult:
                options.action || options.host !== undefined || Rows.leased(Rows.spec(row).task),
              onWaiting: (reason) => waiting(run.id, row.name, reason),
              ...(timeout === undefined ? {} : { timeout }),
            });

            yield* ranOn(agent);

            if (agent !== undefined && done.result._tag === "Passed")
              yield* options.prepared?.(agent) ?? Effect.void;

            return { ...done, startedAt, pool, nix };
          }),
        );

        const claim = {
          project: run.project,
          expected: options.expected,
          run: run.created_at,
          background: backgroundOf(run),
          critical: options.critical ?? Rows.spec(row).critical === true,
          head: asHead(run),
          main: pushOfMain(run),
          release: () => asRelease(run, row.name),
          // A task's: a build or evaluation that follows a deploy is shared with work that doesn't.
          follows:
            row.kind === "task" &&
            Rows.spec(row).afterDeploy === true &&
            Rows.ofDefaultBranch(
              JSON.parse(run.event) as Domain.Event,
              projects.get(run.project)?.defaultBranch,
            ),
          label: `${run.id} ${row.name}`,
          // An action waits on after its run was superseded, since nothing interrupts it.
          ...(options.action ? {} : { owner: run.id }),
          ...(options.spill === undefined ? {} : { spill: options.spill }),
          ...(options.raised === undefined ? {} : { raised: options.raised }),
          // Background work waits from when other work came to wait for it (Slots `raised`), not from before.
          ...(options.since === undefined || backgroundOf(run) ? {} : { since: options.since }),
          memory: options.memory ?? null,
          ...(options.deploy === true ? { deploy: true } : {}),
        };

        const fresh = options.slots.with(claim, running, (busy) =>
          waiting(run.id, row.name, `${options.what}: ${busy}`),
        );

        const work = (reattached ?? fresh).pipe(
          Effect.ensuring(
            Effect.andThen(
              ended,
              Effect.suspend(() => landed ?? Effect.void),
            ),
          ),
          // Its worker, refused at its point of no return, may report before the supersede below has.
          Effect.filterOrElse(
            () => gate?.withdrawn() !== true,
            () => Effect.never,
          ),
        );

        if (options.action) return yield* work;

        const none = {
          usage: { cpuSeconds: null, memoryPeakBytes: null },
          id: "",
          startedAt: null,
          pool,
          nix: undefined,
        };

        const cancelled = Deferred.await(cancelSignal(run.id)).pipe(
          Effect.map((reason) => ({
            ...none,
            result: { _tag: "Died", message: reason } satisfies JobResult,
            cancelled: true as const,
          })),
        );

        const withdrawn = {
          ...none,
          result: { _tag: "Died", message: "withdrawn" } satisfies JobResult,
          withdrawn: true as const,
        };

        // A superseded run's job stops, also once it started, so its slot goes to the runs that go on:
        // infra-891's builds, superseded, held both of the Macs' slots for 25 minutes while the rerun of
        // another pull request waited for one. A deploy finishes, like an action: stopping one mid-switch
        // would leave its host half switched. One whose worker asks before its point of no return stops
        // until it asks (Gate), such as a store build before its upload.
        const superseded = Deferred.await(supersedeSignal(run.id)).pipe(
          Effect.flatMap((reason) =>
            Effect.gen(function* () {
              if (startedAt === null) return withdrawn;

              if (options.stops !== undefined) {
                while (!(yield* options.stops)) yield* Effect.sleep(neededEvery);
              }

              if (deploys) yield* gate?.withdraw ?? Effect.never;

              yield* logTo(
                run,
                row.name,
                row.span_id,
                options.shard,
                runs,
              )({
                _tag: "Log",
                stream: "calder",
                text: `stopped: ${reason}`,
                timestamp: Date.now(),
              });

              return withdrawn;
            }),
          ),
        );

        // Withdrawn shards that started finish, so a rerun repeats only what failed.
        const unwanted =
          options.withdraw === undefined
            ? Effect.never
            : Deferred.await(options.withdraw).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    startedAt === null ? Effect.succeed(withdrawn) : Effect.never,
                  ),
                ),
              );

        // The queue gave it to an agent (Slots `spill`); it only ever does while the job waits.
        const spilled =
          options.spill === undefined
            ? Effect.never
            : Deferred.await(options.spill.signal).pipe(
                Effect.as({
                  ...none,
                  result: { _tag: "Died", message: "an agent took it" } satisfies JobResult,
                  spilled: true as const,
                }),
              );

        return yield* Effect.raceFirst(
          work,
          Effect.raceFirst(
            cancelled,
            Effect.raceFirst(superseded, Effect.raceFirst(unwanted, spilled)),
          ),
        );
      });

    /**
     * Whether the run needs the setup. Tasks that start from it ask once they know they run, so the setup
     * waits for the first of them, or until all of them settled without asking. It runs at once when one
     * of them runs whatever earlier results exist, or when another kind of step waits for it.
     */
    const asked = (
      run: Rows.RunRow,
      reuse: PlanSpec["reuse"],
      setup: string,
      steps: ReadonlyArray<Rows.StepRow>,
    ) => {
      const kinds = new Map(steps.map((s) => [s.name, s.kind]));

      const dependents = steps
        .map(Rows.spec)
        .filter((s) => [...s.needs, ...s.exits, ...s.after].includes(setup));

      const starters = dependents.filter((s) =>
        Rows.setupsOf(s, (name) => kinds.get(name)).includes(setup),
      );

      const eager =
        starters.length < dependents.length ||
        starters.some(
          (s) => !Rows.reusable(s, reuse) || (s.task?.each?.some((e) => e.always) ?? false),
        );

      if (eager) return Effect.succeed(true);

      return until(run.id, [setup, ...starters.map((s) => s.name)], (rows) =>
        rows.some((r) => r.name === setup && r.wanted === 1)
          ? true
          : rows.every((r) => r.name === setup || Rows.terminal(r.status))
            ? false
            : undefined,
      );
    };

    /**
     * Asks for the setups a task starts from once it knows it runs, and waits for them. Returns how the
     * task settles instead of running, when the run was cancelled meanwhile or a setup didn't pass.
     */
    const ready = (run: Rows.RunRow, row: Rows.StepRow, setups: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (setups.length === 0) return null;
        yield* db(
          sql`update steps set wanted = 1 where run_id = ${run.id} and ${sql.in("name", setups)} and wanted = 0`,
        );
        yield* changed(run.id);

        // A task whose setup still runs isn't waiting for a slot yet, so its queue time starts after.
        const pending = (yield* db(Rows.loadSteps(run.id))).some(
          (s) => setups.includes(s.name) && !Rows.terminal(s.status),
        );

        if (pending) {
          // It queues once its setups ended, also for a controller that restarts meanwhile (`placed`'s `since`).
          yield* db(
            sql`update steps set status = 'pending', queued_at = null, waiting = ${`setup ${setups.join(", ")}`} where run_id = ${run.id} and name = ${row.name}
            and status in ('pending', 'queued', 'running')`,
          );
          yield* publishStep(run.id, row.name);
        }

        yield* pending ? depending(ended(run.id, setups)) : ended(run.id, setups);

        if (pending) {
          yield* db(
            sql`update steps set status = 'queued', queued_at = ${Date.now()}, waiting = null where run_id = ${run.id} and name = ${row.name}
            and status in ('pending', 'queued', 'running')`,
          );
          yield* publishStep(run.id, row.name);
        }

        const cancelled = (yield* db(Rows.loadRun(run.id)))?.status === "cancelled";

        const failed = (yield* db(Rows.loadSteps(run.id))).some(
          (s) => setups.includes(s.name) && !Rows.succeeded(s.status),
        );

        const instead: Settled | null = cancelled
          ? { status: "cancelled" }
          : failed
            ? { status: "blocked" }
            : null;

        return instead;
      });

    /** Why an evaluation job came back without derivations, such as an agent's that timed out. */
    const why = (result: JobResult) =>
      result._tag === "Died" || result._tag === "Lost" || result._tag === "Failed"
        ? result.message.split("\n")[0]
        : result._tag;

    /**
     * One job that evaluates builds (Steps.ts `evaluate`) for `row`'s step. It takes an evaluation slot, so
     * one project's builds are evaluated once at a time, in the larger pull-request unit where the project
     * asks for it, no build slot sits idle for the minutes it takes, and no plan waits for it.
     */
    const evaluateHere = (run: Rows.RunRow, row: Rows.StepRow, job: Job, critical: boolean) =>
      Effect.flatMap(estimates.evaluations(run.project), (memory) =>
        execute(
          run,
          row,
          () => job,
          {
            slots: slots.evaluations,
            what: "an evaluation slot",
            expected: 0,
            action: false,
            shard: null,
            workspace: false,
            critical,
            evaluates: true,
            // What an evaluator of the project's last evaluations held, which this host's memory needs room for.
            memory,
          },
          { tests: [], attempts: 0 },
        ),
      );

    /**
     * Bytes one evaluator of the project's next build evaluation is expected to hold, which the agent that
     * takes it keeps room for: the most one of the last ones held, or all it may for a project never measured.
     */
    const evaluationMemory = (project: string) =>
      Effect.map(estimates.evaluations(project), (peak) => peak ?? Evaluators.memory);

    /** Counts what an evaluator of an evaluation held at most toward the project's next ones (`evaluationMemory`). */
    const measured = (run: Rows.RunRow, result: JobResult) =>
      result._tag === "Evaluated" && result.peak !== undefined && result.peak > 0
        ? estimates.evaluated(run.project, {
            run: run.id,
            finishedAt: Date.now(),
            peak: result.peak,
          })
        : Effect.void;

    /** The derivations of `drvs` this host's store lacks. Interrupted, it ends within seconds. */
    const invalid = (drvs: ReadonlyArray<string>) =>
      Exec.exec(["nix-store", "--check-validity", "--print-invalid", ...only(drvs)], {
        forceKillAfter: "5 seconds",
      }).pipe(
        // A path that isn't a store path never went to nix-store, and isn't valid.
        Effect.map((r) =>
          r.exitCode === 0
            ? [...drvs.filter((d) => !only([d]).length), ...r.stdout.split("\n").filter(Boolean)]
            : [...drvs],
        ),
        Effect.provideService(Exec.SpawnerTag, spawner),
        Effect.orElseSucceed(() => [...drvs]),
      );

    /** The controller's Nix settings, which an agent that evaluates compares with its own (Steps.ts `contextNote`). */
    const nixHere = yield* nixSettings.pipe(
      Effect.provideService(Exec.SpawnerTag, spawner),
      Effect.orElseSucceed(() => null),
      Effect.cached,
    );

    /**
     * The Nix version this host's last task ran with, once one did: a host switch gives new jobs its Nix
     * before the controller restarts onto it, and `nixHere` keeps the old one until then.
     */
    let ranHere: string | undefined;

    type Evaluated = Extract<JobResult, { _tag: "Evaluated" }>;

    /**
     * An evaluation job as an agent's worker runs it: the flake and its forge inputs from this
     * host's mirrors through its git endpoint (Remote.ts `readable`), and the controller's Nix settings, which
     * the agent compares with its own (Steps.ts `contextNote`).
     */
    const forEvaluator = (job: Extract<Job, { _tag: "Step" }>, project: string) =>
      Effect.gen(function* () {
        const controller = yield* nixHere;
        const base = config.url.replace(/\/$/, "");

        return {
          ...job,
          run: {
            ...job.run,
            flake: "",
            mirror: `${base}/git/${project}.git`,
            mirrors: Object.fromEntries(
              Object.entries(mirror.byUrl()).map(([url, path]) => [
                url,
                `${base}/git/${basename(path)}`,
              ]),
            ),
            pipelineDir: "",
          },
          ...(job.evaluate === undefined
            ? {}
            : { evaluate: { ...(controller === null ? {} : { controller }), ...job.evaluate } }),
        } satisfies Job;
      });

    /** What evaluations recorded, with the pool each ran in, which the records carry wherever they ran. */
    type Kept = ReadonlyArray<{ readonly recorded: Records; readonly pool: Pool }>;

    const recordsOf = (result: JobResult, pool: Pool): Kept =>
      result._tag === "Evaluated" && result.recorded !== undefined
        ? [{ recorded: result.recorded, pool }]
        : [];

    /**
     * Evaluates builds here, in an evaluation slot; what it records counts for the pool it ran in, which is
     * among the `pools` of the evaluations its result comes from.
     */
    const evaluateLocally = (run: Rows.RunRow, row: Rows.StepRow, job: Job, critical: boolean) =>
      Effect.map(evaluateHere(run, row, job, critical), (r) => {
        const result = sanitized(r.result);

        return { ...r, result, records: recordsOf(result, r.pool), pools: [r.pool] };
      }).pipe(Effect.tap((r) => measured(run, r.result)));

    /**
     * An evaluation's derivations whose paths aren't a derivation's (StorePaths `malformed`) as builds that
     * didn't evaluate, and its records without them.
     */
    const sanitized = (result: JobResult): JobResult => {
      if (result._tag !== "Evaluated") return result;

      const bad = Object.entries(result.derivations).flatMap(([name, d]) => {
        const why = d === null ? null : malformed(d);

        return why === null ? [] : [[name, why] as const];
      });

      const recorded =
        result.recorded === undefined
          ? undefined
          : {
              ...result.recorded,
              evaluations: result.recorded.evaluations.filter(
                (e) => e.derivation === null || malformed(e.derivation) === null,
              ),
            };

      if (bad.length === 0 && recorded?.evaluations.length === result.recorded?.evaluations.length)
        return result;

      return {
        ...result,
        derivations: {
          ...result.derivations,
          ...Object.fromEntries(bad.map(([name]) => [name, null])),
        },
        errors: { ...result.errors, ...Object.fromEntries(bad) },
        ...(recorded === undefined ? {} : { recorded }),
      };
    };

    /** The builds an agent's evaluation got, with the ones the controller evaluated after it. */
    const merged = (agent: Evaluated, local: Evaluated): Evaluated => {
      const uses: Record<string, Array<string>> = {};

      for (const [name, used] of [...Object.entries(agent.uses), ...Object.entries(local.uses)]) {
        uses[name] = [...new Set([...(uses[name] ?? []), ...used])];
      }

      return {
        _tag: "Evaluated",
        derivations: { ...agent.derivations, ...local.derivations },
        tooLarge: local.tooLarge,
        uses,
        ...(local.errors === undefined ? {} : { errors: local.errors }),
      };
    };

    /**
     * Evaluates builds (Steps.ts `evaluate`) on an agent where `evaluator` allows, which pushes the
     * derivations to this host's store, or here. It waits for an agent's slot and room rather than a plan
     * slot, so other runs' plans don't queue behind it. Where the agent's evaluation fails, it evaluates
     * here only when it may (`here`), or when no agent that evaluates is around any more: the caller tries
     * an agent once more first, since this host evaluates several times slower and is the controller.
     * Where its derivations didn't reach this store, it evaluates here. Builds the agent couldn't evaluate,
     * such as one that needs another system's build to evaluate or more memory than the agent has, are
     * evaluated here after it. What either recorded counts for the run's trust: the agent evaluates in the
     * run's pool, whose other jobs, a pull request's tasks among them, run as the same user (`records`).
     */
    const evaluateBuilds = (
      run: Rows.RunRow,
      row: Rows.StepRow,
      job: Job,
      critical: boolean,
      here: boolean,
    ) =>
      Effect.gen(function* () {
        const say = (text: string) =>
          logTo(
            run,
            row.name,
            row.span_id,
            null,
            stepRuns(run.id, row.name),
          )({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

        // A worker that evaluated across a restart goes on where it runs, and `execute` reattaches to it: a
        // local one ran in this host's sandbox, so its records count for the pool it ran in, whatever agent
        // connected since; an agent's is checked as any agent's evaluation.
        const adopted = jobs
          .adopted()
          .find(
            (a) =>
              a.spec._tag === "Step" &&
              a.spec.run.id === run.id &&
              a.spec.step === row.name &&
              a.spec.evaluate !== undefined,
          );

        // The plan's derivations go to the agent's commands as arguments: anything but a store path stays here.
        const odd =
          job._tag === "Step"
            ? job.evaluate?.planned.find((p) => !storeDrv.test(p.drv))
            : undefined;

        if (odd !== undefined)
          yield* say(
            `${odd.name}'s derivation ${JSON.stringify(odd.drv)} isn't a store path, so the builds are evaluated here`,
          );

        if (
          job._tag === "Step" &&
          job.evaluate !== undefined &&
          adopted?.placement !== null &&
          odd === undefined &&
          // An agent that evaluates is connected, or was moments ago (Agents `evaluating`). It evaluates in
          // the run's pool, a pull request's in its sandbox (Agents `takesEvaluation`).
          (adopted !== undefined || (yield* agents.evaluating(poolOf(run))))
        ) {
          const remote = yield* forEvaluator(job, run.project);

          const r = yield* execute(
            run,
            row,
            () => remote,
            {
              slots: slots.agents,
              what: "an evaluator agent's slot",
              expected: 0,
              action: false,
              shard: null,
              workspace: false,
              critical,
              remote: true,
              evaluation: true,
              memory: yield* evaluationMemory(run.project),
            },
            { tests: [], attempts: 0 },
          );

          if (stopped(r)) return { ...r, records: [] as Kept, pools: [] };
          yield* measured(run, r.result);

          const odder =
            r.result._tag === "Evaluated"
              ? Object.entries(r.result.derivations).find(
                  ([, d]) => d !== null && malformed(d) !== null,
                )
              : undefined;

          if (odder !== undefined) {
            yield* say(
              `the agent reported ${odder[0]}'s derivation as ${JSON.stringify(odder[1])}, which isn't one, so the builds are evaluated here`,
            );
          } else if (r.result._tag === "Evaluated") {
            const agent = r.result;

            const drvs = Object.values(agent.derivations).flatMap((d) =>
              d === null ? [] : [d.drv],
            );

            const missing = drvs.length === 0 ? [] : yield* invalid(drvs);

            if (missing.length === 0) {
              const kept = recordsOf(agent, r.pool);
              const { recorded: _, ...result } = agent;

              // What Nix couldn't evaluate there (an error tryEval can't catch, such as an import from another
              // system's build) or that outgrew the agent's memory; an attribute that threw throws here too.
              const failed = job.evaluate.builds.filter(
                (b) => b.name in agent.tooLarge || agent.errors?.[b.name] !== undefined,
              );

              if (failed.length === 0)
                return { ...r, result: result as JobResult, records: kept, pools: [r.pool] };

              const reason =
                agent.tooLarge[failed[0]!.name] ?? agent.errors?.[failed[0]!.name] ?? "it threw";

              yield* say(
                `the agent didn't evaluate ${failed.map((b) => b.name).join(", ")} (${reason.split("\n")[0]}), so they are evaluated here`,
              );

              const got = job.evaluate.builds.flatMap((b) => {
                const d = agent.derivations[b.name] ?? null;

                return d === null ? [] : [{ name: b.name, drv: d.drv }];
              });

              const local = yield* evaluateLocally(
                run,
                row,
                {
                  ...job,
                  evaluate: { builds: failed, planned: [...job.evaluate.planned, ...got] },
                },
                critical,
              );

              if (stopped(local)) return local;

              if (local.result._tag !== "Evaluated") {
                yield* say(`evaluating them here failed too: ${why(local.result)}`);

                return { ...r, result: result as JobResult, records: kept, pools: [r.pool] };
              }

              return {
                ...local,
                result: merged(result as Evaluated, local.result),
                records: [...kept, ...local.records],
                pools: [r.pool, ...local.pools],
              };
            }

            yield* say(
              `this host's store lacks ${missing.length} of the derivations the agent pushed, such as ${missing[0]}, so the builds are evaluated here`,
            );
          } else if (!here && r.startedAt !== null && (yield* agents.evaluating(poolOf(run)))) {
            // An agent ran it and failed, such as at the push: it runs there once more. One that no agent
            // took evaluates here at once.
            return { ...r, records: [] as Kept, pools: [] };
          } else {
            yield* say(
              `evaluating on an agent failed: ${why(r.result)}; the builds are evaluated here`,
            );
          }
        }

        return yield* evaluateLocally(run, row, job, critical);
      });

    /**
     * Gives the evaluated builds' steps their derivations, the edges between builds a plan would have given
     * and the critical path those make, in the steps and the run's plan, and keeps what they recorded. A
     * step keeps the first derivation it got, from the evaluation's worker as it went or from its result,
     * so applying the same builds again changes nothing; edges only add. Returns the builds of `result`
     * whose steps hold a derivation now, and the uses it found for each. Builds a worker `reported` as it
     * went apply only while the run hasn't ended, and their uses stay out of the plan: the worker found them
     * before it had every build, so one may skip a build between them that turns out reused.
     */
    const applyEvaluated = (
      run: Rows.RunRow,
      result: Pick<Evaluated, "derivations" | "uses">,
      records: Kept,
      pools: ReadonlyArray<Pool>,
      { reported = false }: { readonly reported?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const { derivations, uses } = result;

        // A report holds roots of its own, within its time (`take`).
        if (!reported)
          yield* rootDerivations(
            run,
            Object.values(derivations).flatMap((d) => (d === null ? [] : [d.drv])),
          );

        for (const { recorded, pool } of records) yield* db(Rows.keepRecords(run, pool, recorded));

        const applied = yield* db(
          sql.withTransaction(
            Effect.gen(function* () {
              const plan = yield* Rows.loadPlan(run.id);
              const now = reported ? yield* Rows.loadRun(run.id) : run;

              if (
                plan === undefined ||
                now === undefined ||
                (reported && !(activeStatuses as ReadonlyArray<string>).includes(now.status))
              )
                return { changed: [], holding: [], found: {} };

              const [stored] = yield* sql<{
                provenance: Pool | null;
              }>`select provenance from run_plans where run_id = ${run.id}`;

              const writer =
                stored?.provenance ??
                Rows.provenanceOf(run, projects.get(run.project)?.defaultBranch);

              // An evaluation of another pool than the plan's, as when the default branch changed between them,
              // leaves a plan no run takes: within a run only the default branch's pool and the trusted one
              // differ, and the plan is then only as trusted as a push of another branch's. A plan from before
              // migration 0037 gets its pool as of now, so a later change of the default branch can't promote
              // what an evaluation added; as the default branch's it stays without one, since it may have
              // planned while its branch wasn't.
              const provenance = !pools.every((p) => p === writer)
                ? "trusted"
                : (stored?.provenance ?? (writer === "default-branch" ? null : writer));

              const deps = new Map(
                plan.steps.map((s) => [s.name, new Set([...s.needs, ...s.after, ...s.exits])]),
              );

              const before = new Map(plan.steps.map((s) => [s.name, s.build?.drv ?? null]));

              // Whether the step keeps the derivation `result` names for it, if it names one.
              const kept = (name: string) => {
                const drv = before.get(name) ?? null;

                return drv === null || (derivations[name]?.drv ?? drv) === drv;
              };

              // Whether `from` waits for `to`, directly or through other steps.
              const waitsFor = (from: string, to: string, seen = new Set<string>()): boolean => {
                if (from === to) return true;

                if (seen.has(from)) return false;
                seen.add(from);

                return [...(deps.get(from) ?? [])].some((d) => waitsFor(d, to, seen));
              };

              const found: Record<string, ReadonlyArray<string>> = {};

              const steps = Rows.criticalPath(
                plan.steps.map((s): PlannedStep => {
                  const derivation =
                    s.build === null || s.build.drv !== null
                      ? undefined
                      : (derivations[s.name] ?? undefined);

                  // A use that would close a cycle with the plan's own order (a worker's mistake, or a rule that
                  // put a build after one that uses it) is left out: the run would wait forever. So is one found
                  // from another derivation than a step keeps, such as a report again after a restart.
                  const more = (uses[s.name] ?? []).filter(
                    (n) =>
                      !s.needs.includes(n) &&
                      deps.has(n) &&
                      !waitsFor(n, s.name) &&
                      kept(s.name) &&
                      kept(n),
                  );

                  for (const n of more) deps.get(s.name)!.add(n);
                  found[s.name] = more;

                  return {
                    ...s,
                    needs: reported ? s.needs : [...s.needs, ...more],
                    build:
                      derivation === undefined || s.build === null
                        ? s.build
                        : {
                            ...s.build,
                            drv: derivation.drv,
                            out: derivation.out,
                            system: derivation.system,
                          },
                  };
                }),
                run.fork === 1,
              );

              const attrs = Object.fromEntries(
                plan.steps.flatMap((s) =>
                  s.build === null || s.build.drv !== null || !(s.name in derivations)
                    ? []
                    : [[s.build.attr, derivations[s.name] ?? null]],
                ),
              );

              // Evaluated at this revision, like the plan's own evaluations, so a trusted run may take them too.
              const trusted =
                plan.trusted === undefined
                  ? {}
                  : { trusted: [...new Set([...plan.trusted, ...Object.keys(attrs)])].toSorted() };

              const merged = { ...plan.derivations, ...attrs };
              yield* sql`update run_plans set plan = ${JSON.stringify({ ...plan, steps, derivations: merged, ...trusted })},
          provenance = ${provenance} where run_id = ${run.id}`;
              yield* sql`update runs set shells = ${JSON.stringify(Rows.shellsOf({ derivations: merged }))} where id = ${run.id}`;

              const updated = steps.filter(
                // oxlint-disable-next-line schnau/no-json-stringify-equality -- a step changed when the spec its row stores as JSON would
                (s, i) => JSON.stringify(s) !== JSON.stringify(plan.steps[i]),
              );

              for (const s of updated)
                yield* sql`update steps set spec = ${JSON.stringify(s)} where run_id = ${run.id} and name = ${s.name}`;

              return {
                changed: updated.map((s) => s.name),
                holding: steps.flatMap((s) =>
                  s.name in derivations && s.build !== null && s.build.drv !== null ? [s.name] : [],
                ),
                found,
              };
            }),
          ),
        );

        yield* Effect.forEach(applied.changed, (n) => publishStep(run.id, n), { discard: true });

        return applied;
      });

    /**
     * Per run, once its first build without a derivation runs: when its evaluation ended, with the builds
     * whose attributes were too large, and each waiting build's turn, which comes once its step holds a
     * derivation from the evaluation's worker as it goes (`reported`), with the uses the worker found for it.
     */
    const evaluations = new Map<
      string,
      {
        readonly ended: Deferred.Deferred<ReadonlyMap<string, string>>;
        readonly applied: Map<string, Deferred.Deferred<ReadonlyArray<string>>>;
      }
    >();

    const turnOf = (
      applied: Map<string, Deferred.Deferred<ReadonlyArray<string>>>,
      name: string,
    ) => {
      const turn = applied.get(name) ?? Deferred.makeUnsafe<ReadonlyArray<string>>();
      applied.set(name, turn);

      return turn;
    };

    /** Per run, the reports under way (`reported`), which `finish` lets end before it drops the run's roots. */
    const reporting = new Map<string, Set<Deferred.Deferred<void>>>();

    /**
     * Gives builds an evaluation's worker got before it ended their derivations, those this host's store
     * holds and roots, as its result does once it ends (`evaluateBuilds`), and lets their steps go on.
     * Returns the reported derivations it holds roots of, also those of a run that ended meanwhile, which
     * took none: the worker pushes the others again at the end, and their builds wait for its result.
     */
    const reported = (runId: string, builds: EvaluatedBuilds, pool: Pool) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const done = Deferred.makeUnsafe<void>();
          reporting.set(runId, (reporting.get(runId) ?? new Set()).add(done));

          return done;
        }),
        () => take(runId, builds, pool),
        (done) =>
          Effect.sync(() => {
            const under = reporting.get(runId);
            under?.delete(done);

            if (under?.size === 0) reporting.delete(runId);
            Deferred.doneUnsafe(done, Effect.void);
          }),
      );

    const take = (runId: string, builds: EvaluatedBuilds, pool: Pool) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));
        const named = Object.entries(builds.derivations).filter(([, d]) => malformed(d) === null);

        // One that ended dropped its derivations' roots (`finish`).
        if (
          run === undefined ||
          !(activeStatuses as ReadonlyArray<string>).includes(run.status) ||
          named.length === 0
        )
          return [];

        // `finish` waits for the report, so a store that stops answering would hold the ended run's roots and
        // its retry: the report waits for the store at most `ReportLimit`, and one out of time, or whose
        // worker went, takes nothing, and its builds wait for the evaluation's result. Its commands then end
        // in the controller's scope, which a command the kernel can't kill would hold, before the roots they
        // made go, which are the report's own: a run that ended or began again meanwhile keeps none of them.
        const dir = join(
          Outputs.derivationRoots(config.stateDir),
          run.id,
          `report-${randomUUID()}`,
        );

        const checking = yield* Effect.forkIn(
          Effect.gen(function* () {
            const missing = new Set(yield* invalid(named.map(([, d]) => d.drv)));

            return yield* rooted(
              dir,
              named.flatMap(([, d]) => (missing.has(d.drv) ? [] : [d.drv])),
            );
          }),
          scope,
        );

        const dropped = Effect.forkIn(
          Fiber.interrupt(checking).pipe(
            Effect.andThen(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
          ),
          scope,
        );

        const checked = yield* Fiber.join(checking).pipe(
          Effect.timeoutOption(reportLimit),
          Effect.onInterrupt(() => Effect.asVoid(dropped)),
        );

        if (Option.isNone(checked)) {
          yield* dropped;

          yield* Effect.logWarning(
            `${runId}: this host's store didn't check and root the derivations of ${named.length} builds its evaluation reported in time; they wait for its result`,
          );

          return [];
        }

        const held = checked.value;
        const derivations = Object.fromEntries(named.filter(([, d]) => held.has(d.drv)));
        const refused = new Set(Object.keys(builds.derivations).filter((n) => !(n in derivations)));

        if (refused.size > 0)
          yield* Effect.logWarning(
            `${runId}: this host's store lacks or can't root the derivations of ${refused.size} builds its evaluation reported, such as ${[...refused][0]}; they wait for its result`,
          );

        const { holding, found } = yield* applyEvaluated(
          run,
          {
            derivations,
            // A use found from a derivation it refused may not be of the one the step keeps.
            uses: Object.fromEntries(
              Object.entries(builds.uses).flatMap(([name, used]) =>
                name in derivations ? [[name, used.filter((n) => !refused.has(n))]] : [],
              ),
            ),
          },
          [],
          [pool],
          { reported: true },
        );

        const applied = evaluations.get(runId)?.applied;

        if (applied !== undefined)
          for (const name of holding)
            yield* Deferred.succeed(turnOf(applied, name), found[name] ?? []);

        return named.flatMap(([, d]) => (held.has(d.drv) ? [d.drv] : []));
      });

    /**
     * Evaluates the builds the run's plan left unevaluated (Resolve.ts `resolve`) in one job of the first
     * of them that runs, as its plan would have: in one evaluator while they fit, recording their
     * footprints. The others wait for it, not each evaluating the flake, and each goes on once its own
     * derivation is in: the job's worker reports them as it gets them (`reported`). Their steps then get the
     * derivations and the edges between builds a plan gives, so they build where their system builds and
     * an output that exists is reused; the run's plan gets them for later plans of the same tree. Where the
     * evaluation fails, each build still without a derivation evaluates its attribute itself. Returns why
     * the build's attribute was too large to evaluate, if it was.
     */
    const evaluation = (
      run: Rows.RunRow,
      name: string,
      job: (step: string, evaluate: NonNullable<Extract<Job, { _tag: "Step" }>["evaluate"]>) => Job,
    ) =>
      Effect.gen(function* () {
        const pending = evaluations.has(run.id);
        const state = yield* started(run, name, job);
        const turn = turnOf(state.applied, name);
        const result = state.ended;
        // Its derivation may have landed before it took its turn.
        const row = yield* db(Rows.loadStep(run.id, name));

        if (row !== undefined && (Rows.spec(row).build?.drv ?? null) !== null)
          return {
            result,
            tooLarge: undefined,
            uses: Deferred.isDoneUnsafe(turn) ? yield* Deferred.await(turn) : [],
          };

        const ready = Effect.raceFirst(
          Deferred.await(turn).pipe(Effect.map((uses) => ({ result, tooLarge: undefined, uses }))),
          Deferred.await(result).pipe(
            Effect.map((tooLarge) => ({
              result,
              tooLarge: tooLarge.get(name),
              uses: [] as ReadonlyArray<string>,
            })),
          ),
        );

        // The build that started it shows the evaluation's job instead.
        if (!pending) return yield* ready;
        yield* waiting(run.id, name, "the run's builds to be evaluated");

        return yield* depending(ready).pipe(Effect.ensuring(waiting(run.id, name, null)));
      });

    /** The run's evaluation, started as `name`'s job unless one runs, in the controller's scope (`evaluation`). */
    const started = (
      run: Rows.RunRow,
      name: string,
      job: (step: string, evaluate: NonNullable<Extract<Job, { _tag: "Step" }>["evaluate"]>) => Job,
    ) =>
      Effect.gen(function* () {
        const pending = evaluations.get(run.id);

        if (pending !== undefined) return pending;

        const state = {
          ended: Deferred.makeUnsafe<ReadonlyMap<string, string>>(),
          applied: new Map<string, Deferred.Deferred<ReadonlyArray<string>>>(),
        };

        evaluations.set(run.id, state);
        // The build that starts it may end before the others got theirs.
        yield* Effect.forkIn(
          evaluate(run, name, job).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`evaluating ${run.id}'s builds failed`, cause).pipe(
                Effect.as(new Map<string, string>()),
              ),
            ),
            Effect.tap((tooLarge) => Deferred.succeed(state.ended, tooLarge)),
            Effect.onInterrupt(() => Deferred.succeed(state.ended, new Map())),
          ),
          scope,
        );

        return state;
      });

    /**
     * Takes the run's evaluation a restart left running, as soon as the run is driven again: once every
     * build had its derivation, no build waits for it, but its result still keeps footprint records, and
     * Jobs stops an adopted worker no step took after 10 minutes. `finish` waits for it.
     */
    const resumed = (run: Rows.RunRow) =>
      Effect.suspend(() => {
        const adopted =
          evaluations.has(run.id) || !(activeStatuses as ReadonlyArray<string>).includes(run.status)
            ? undefined
            : adoptedEvaluation(run.id);

        return adopted === undefined
          ? Effect.void
          : Effect.asVoid(
              started(run, adopted.step, (step, evaluate) => ({ ...adopted, step, evaluate })),
            );
      });

    /** The step job of the run's evaluation that a restart left running, if no step took it yet. */
    const adoptedEvaluation = (runId: string) =>
      jobs
        .adopted()
        .flatMap((a) =>
          a.spec._tag === "Step" && a.spec.run.id === runId && a.spec.evaluate !== undefined
            ? [a.spec]
            : [],
        )[0];

    /** The run's evaluation (`evaluation`), with the builds whose attributes were too large. */
    const evaluate = (
      run: Rows.RunRow,
      name: string,
      job: (step: string, evaluate: NonNullable<Extract<Job, { _tag: "Step" }>["evaluate"]>) => Job,
    ) =>
      Effect.gen(function* () {
        const order = (yield* db(Rows.loadPlan(run.id)))?.deferred ?? [];
        const rank = (attr: string) => (order.includes(attr) ? order.indexOf(attr) : order.length);

        /** The builds still without a derivation, and those with one, which they may use. */
        const left = Effect.map(db(Rows.loadSteps(run.id)), (rows) => {
          const builds = rows
            .map(Rows.spec)
            .flatMap((s) =>
              s.build === null
                ? []
                : [{ name: s.name, build: s.build, critical: s.critical === true }],
            );

          return {
            what: {
              builds: builds
                .flatMap((b) =>
                  b.build.drv === null ? [{ name: b.name, attr: b.build.attr }] : [],
                )
                .toSorted((a, b) => rank(a.attr) - rank(b.attr)),
              planned: builds.flatMap((b) =>
                b.build.drv === null ? [] : [{ name: b.name, drv: b.build.drv }],
              ),
            },
            critical: builds.some((b) => b.build.drv === null && b.critical),
          };
        });

        let { what, critical } = yield* left;
        // A worker that was evaluating when the controller restarted goes on, as its step's job, also once
        // every build has its derivation: its result still keeps footprint records (`finish`).
        const adopted = adoptedEvaluation(run.id);

        if (what.builds.length === 0 && adopted === undefined) return new Map<string, string>();
        const by = adopted?.step ?? name;

        const row = (yield* db(Rows.loadStep(run.id, by)))!;

        const say = (text: string) =>
          logTo(
            run,
            row.name,
            row.span_id,
            null,
            stepRuns(run.id, row.name),
          )({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

        let r = yield* evaluateBuilds(run, row, job(by, what), critical, false);

        // It fails mostly when the host is short of memory, as when a worker's unit times out starting, or
        // when the agent's push of its derivations to this host's store fails. While an agent that
        // evaluates is around, one tries again, from its cache of what it evaluated, before this host does.
        // The builds its worker reported as it went keep their derivations.
        if (r.result._tag !== "Evaluated" && !stopped(r)) {
          ({ what, critical } = yield* left);

          if (what.builds.length === 0) return new Map<string, string>();
          yield* say(
            `evaluating the builds together failed, so it tries once more: ${why(r.result)}`,
          );
          r = yield* evaluateBuilds(run, row, job(by, what), critical, true);
        }

        if (r.result._tag !== "Evaluated") {
          if (!stopped(r))
            yield* say(
              `evaluating the builds together failed again, so each evaluates its own attribute: ${why(r.result)}`,
            );

          return new Map<string, string>();
        }

        yield* applyEvaluated(run, r.result, r.records, r.pools);

        return new Map(Object.entries(r.result.tooLarge));
      });

    /**
     * A rerun redoes only what didn't pass (F46). A step that passed in the run it repeats, or took that
     * run's result, settles as reused from it when it would do the same again: a task with the same key,
     * an action with the same inputs. That includes steps that otherwise never take a result, such as
     * deploys and OTA publishes, whose effect the earlier run already had; `calder rerun --force` runs
     * them again.
     */
    const fromRerun = (
      run: Rows.RunRow,
      name: string,
      same: { readonly key: string } | { readonly inputs: Record<string, Outcome> },
      granted: {
        /** The secrets the step gets: one that changed, such as a rotated token, has to ship. */
        readonly secrets: Record<string, string>;
        /** The step's deploy lease, if it takes one (WorkerServer.ts `leaseOf`). */
        readonly lease: string | undefined;
        readonly promotes?: string;
      },
    ) =>
      Effect.gen(function* () {
        // Recorded for every step, so a rerun of this run can compare. Without the controller's key a digest
        // would be an unkeyed hash, which gives a short secret away, so a step with secrets records none and
        // runs again on every rerun.
        const secrets = Object.keys(granted.secrets).length > 0;

        const digest =
          secrets && config.placementKey !== null
            ? secretsDigest(config.placementKey, granted.secrets)
            : null;

        yield* db(
          sql`update steps set secrets_digest = ${digest} where run_id = ${run.id} and name = ${name}`,
        );
        const of = run.rerun_of;

        if (of === null || of === undefined) return undefined;
        const earlier = yield* db(Rows.loadStep(of, name));

        if (earlier === undefined || !Rows.succeeded(earlier.status)) return undefined;

        if ("key" in same && earlier.key !== same.key) return undefined;

        if (
          secrets
            ? digest === null || earlier.secrets_digest !== digest
            : (earlier.secrets_digest ?? null) !== null
        )
          return undefined;
        // A newer run deployed the same step since, so what this one deployed no longer runs there.
        const origin = earlier.reused_from ?? of;

        if (granted.lease !== undefined || granted.promotes !== undefined) {
          const [newest] = yield* db(
            granted.promotes === undefined
              ? sql<{
                  run: number;
                }>`select run from lease_steps where project = ${granted.lease} and step = ${name}`
              : sql<{
                  run: number;
                }>`select run from host_generations where host = ${granted.promotes}
                  and project = ${run.project} and step = ${name} order by generation desc limit 1`,
          );

          const deployed = yield* db(Rows.loadRun(origin));

          if (newest === undefined || deployed === undefined || newest.run !== deployed.number)
            return undefined;
        }

        if ("inputs" in same) {
          const steps = new Map((yield* db(Rows.loadSteps(of))).map((s) => [s.name, s]));

          const changed = Object.entries(same.inputs).some(([n, outcome]) => {
            const was = steps.get(n);

            // oxlint-disable-next-line schnau/no-json-stringify-equality -- `was` is the outcome the journal stored as JSON, which drops undefined fields
            return was === undefined || JSON.stringify(outcomeOf(was)) !== JSON.stringify(outcome);
          });

          if (changed) return undefined;
        }

        const outputs = JSON.parse(earlier.outputs ?? "{}") as Record<string, string>;

        // An output that left the store can't stand in for running the step.
        if (!Object.values(outputs).every((path) => existsSync(path))) return undefined;

        return {
          status: "reused",
          value: earlier.value === null ? null : JSON.parse(earlier.value),
          outputs,
          key: earlier.key,
          reusedFrom: origin,
        } satisfies Settled;
      });

    /**
     * Takes `keys` for a step's jobs, waiting while other jobs hold them unless the step runs whatever
     * results exist (`wait` false), and returns undefined once the run is cancelled or superseded meanwhile.
     * A step whose worker the controller adopted takes over what that worker held. Released when the step
     * ends, at the latest.
     */
    /** Completes once the run is cancelled or superseded. */
    const stopping = (run: Rows.RunRow) =>
      Effect.raceFirst(
        Deferred.await(cancelSignal(run.id)),
        Deferred.await(supersedeSignal(run.id)),
      ).pipe(Effect.asVoid);

    /**
     * Waits until no other job holds any of `keys`, raising those it waits for unless the run is background
     * work; false once the run is cancelled or superseded meanwhile.
     */
    const landed = (run: Rows.RunRow, keys: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        const flights = flightsOf(run.project);

        return Effect.raceFirst(
          awaiting(
            run,
            flights.holders(keys),
            flights.landing(keys, { raise: !backgroundOf(run) }),
          ).pipe(Effect.as(true)),
          stopping(run).pipe(Effect.as(false)),
        );
      });

    /**
     * Takes `keys` for a step's jobs, waiting while other jobs hold them unless the step runs whatever
     * results exist (`wait` false), and returns undefined once the run is cancelled or superseded meanwhile.
     * A step whose worker the controller adopted takes over what that worker held. A claim is taken and
     * given its release in one step, which no interrupt splits; only the wait before is interruptible.
     * Released when the step ends, at the latest.
     */
    const claimFor = (run: Rows.RunRow, name: string, keys: ReadonlyArray<string>, wait: boolean) =>
      Effect.gen(function* () {
        const at = `${run.id}\0${name}`;
        const flights = flightsOf(run.project);

        while (true) {
          // Looks and takes in one synchronous step: a key another job took since the wait sends it back to
          // waiting instead of leaving it a part of the keys.
          const claim = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const adopted = adoptedClaims.get(at);

              if (adopted !== undefined) {
                adoptedClaims.delete(at);

                return adopted;
              }

              return wait && keys.some((k) => flights.has(k))
                ? undefined
                : flights.takeNow(keys, at);
            }),
            (c) => c?.release() ?? Effect.void,
          );

          if (claim !== undefined) return claim;

          if (!(yield* landed(run, keys))) return undefined;
        }
      });

    /** The values of other steps that a task interpolates, which its key covers. */
    const interpolated = (task: TaskSpec, byName: ReadonlyMap<string, Rows.StepRow>) =>
      Object.fromEntries(
        task.interpolates.map((n) => [n, JSON.parse(byName.get(n)?.value ?? "null")]),
      );

    /**
     * Records how a shard of a task ended, and the result of its key once it passed. Its outputs are rooted
     * before its rows name them, and its row and result commit together.
     */
    const recordShard = (
      run: Rows.RunRow,
      name: string,
      index: number,
      key: string,
      r: { readonly result: JobResult; readonly usage: Usage; readonly startedAt: number | null },
    ) =>
      Effect.gen(function* () {
        const now = Date.now();

        yield* Outputs.rooting.withPermits(1)(
          Effect.gen(function* () {
            if (r.result._tag === "Passed") yield* keep(r.result.outputs);

            yield* db(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`insert or replace into shards (run_id, step, shard, key, status, started_at, finished_at, cpu_seconds, memory_peak)
                  values (${run.id}, ${name}, ${index}, ${key}, ${r.result._tag === "Passed" ? "passed" : "failed"}, ${r.startedAt}, ${now},
                    ${r.usage.cpuSeconds}, ${r.usage.memoryPeakBytes})`;

                  if (r.result._tag === "Passed")
                    yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, provenance)
                    values (${key}, ${run.id}, ${name}, ${run.trust}, ${JSON.stringify(r.result.value ?? null)},
                      ${JSON.stringify(r.result.outputs ?? {})}, ${now}, ${poolOf(run)})`;
                }),
              ),
            );
          }),
        );

        if (r.startedAt !== null)
          yield* estimates.shardSettled(run.project, {
            run: run.id,
            step: name,
            index,
            startedAt: r.startedAt,
            finishedAt: now,
            memoryPeak: r.usage.memoryPeakBytes,
          });
      });

    const step = (runId: string, name: string) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));
        const row = yield* db(Rows.loadStep(runId, name));

        if (run === undefined || row === undefined) return "died" as const;
        yield* resumed(run);

        if (Rows.terminal(row.status)) return row.status;

        // Such as one superseded since the restart, whose deploy goes on (`settle`).
        if (run.status === "cancelled") return yield* settle(run, row, { status: "cancelled" });

        const spec = Rows.spec(row);

        if (
          spec.build !== null &&
          spec.build.drv !== null &&
          spec.build.out !== null &&
          (yield* available(spec.build.out))
        ) {
          yield* share(run, name, spec.build.out);

          return yield* settle(run, row, {
            status: "reused",
            value: spec.build.out,
            key: spec.build.drv,
          });
        }

        let all = yield* db(Rows.loadSteps(runId));
        let byName = new Map(all.map((s) => [s.name, s]));
        const setups = Rows.setupsOf(spec, (n) => byName.get(n)?.kind);

        // Builds the run's evaluation found this step uses (see `evaluation`) came after the plan, which the
        // run waited for.
        // A dependency that runs again (`retry`) after this step's driver saw it end is late the same way.
        const late = upstream(spec).filter(
          (n) => !setups.includes(n) && byName.has(n) && !Rows.terminal(byName.get(n)!.status),
        );

        if (late.length > 0) {
          yield* depending(ended(runId, late));
          all = yield* db(Rows.loadSteps(runId));
          byName = new Map(all.map((s) => [s.name, s]));
        }

        const deps = [...spec.needs, ...spec.after]
          .filter((n) => !setups.includes(n))
          .map((n) => byName.get(n)?.status ?? "blocked");

        if (deps.some((status) => !Rows.succeeded(status) && status !== "skipped"))
          return yield* settle(run, row, { status: "blocked" });

        const skippedDeps = [...spec.needs, ...spec.after].flatMap((n) => {
          const dep = byName.get(n);

          return dep?.status === "skipped" ? [dep] : [];
        });

        if (skippedDeps[0] !== undefined) {
          return yield* settle(run, row, {
            status: "skipped",
            error: {
              tag: skippedDeps.every((dep) => dep.error_tag === Rows.skippedByTask)
                ? Rows.skippedByTask
                : "Skipped",
              message: `${skippedDeps[0].name} was skipped`,
              json: null,
            },
          });
        }

        // What the step needs of the run's plan, from its columns: the plan itself is up to 1.4 MB.
        const { reuse, shells: planShells } = Rows.planned(run);

        if (spec.setup !== null && !(yield* asked(run, reuse, name, all))) {
          const cancelled = (yield* db(Rows.loadRun(runId)))?.status === "cancelled";

          return yield* settle(
            run,
            row,
            cancelled
              ? { status: "cancelled" }
              : { status: "reused", key: spec.setup.deps, unneeded: true },
          );
        }

        yield* db(
          // One queued before a restart keeps its stamp, and its place in the queues with it.
          sql`update steps set status = 'queued', queued_at = coalesce(queued_at, ${Date.now()}) where run_id = ${runId} and name = ${name}
          and status in ('pending', 'queued', 'running')`,
        );
        yield* publishStep(runId, name);

        // An action reads the outcomes of its exits; a task's (`afterEnded`) only order it.
        const read = [
          ...spec.needs.filter((n) => !setups.includes(n)),
          ...(spec.action === null ? [] : spec.exits),
        ];

        const inputs = Object.fromEntries(read.map((n) => [n, outcomeOf(byName.get(n)!)]));
        const expected = Estimates.of(yield* estimates.steps(run.project), name);
        // The dev shells the plan evaluated, which a task or setup enters without evaluating the flake again.
        const shells = spec.task === null && spec.setup === null ? {} : { shells: planShells };

        const pipelineDir = yield* mirror.pipelineDir(run.project, run.sha).pipe(Effect.orDie);
        const info = runInfo(run, pipelineDir);

        const collect = {
          tests: [] as Array<HeardTest>,
          attempts: 0,
        };

        const stepJob = (extra: Partial<Extract<Job, { _tag: "Step" }>> = {}): Job => ({
          _tag: "Step",
          run: info,
          step: name,
          shard: null,
          attempt: 1,
          workspace: null,
          inputs,
          secrets: {},
          derivation: null,
          deps: null,
          files: null,
          ...shells,
          ...extra,
        });

        if (spec.output !== null) {
          const task = byName.get(spec.output.task)!;
          const outputs = JSON.parse(task.outputs ?? "{}") as Record<string, string>;
          const path = outputs[spec.output.output];

          return yield* settle(
            run,
            row,
            path === undefined
              ? {
                  status: "died",
                  error: {
                    tag: "Died",
                    message: `${spec.output.task} did not produce ${spec.output.output}`,
                    json: null,
                  },
                }
              : { status: "passed", value: path, key: path },
          );
        }

        if (spec.build !== null) {
          let build = spec.build;

          // Of the builds it turned out to use, as a plan that evaluated it would have had it wait for,
          // those that didn't pass, once all passed or one didn't.
          const unpassed = (uses: ReadonlyArray<string>) => {
            const others = uses.filter((n) => !spec.needs.includes(n));

            return others.length === 0
              ? Effect.succeed([])
              : until(runId, others, (rows) => {
                  const failed = others.filter((n) => {
                    const status = rows.find((r) => r.name === n)?.status ?? "blocked";

                    return Rows.terminal(status) && !Rows.succeeded(status);
                  });

                  return failed.length > 0 || rows.every((r) => Rows.terminal(r.status))
                    ? failed
                    : undefined;
                });
          };

          if (build.drv === null) {
            const {
              result,
              tooLarge: large,
              uses: found,
            } = yield* evaluation(run, name, (step, evaluate) =>
              stepJob({ step, inputs: {}, evaluate }),
            );

            const now = (yield* db(Rows.loadStep(runId, name))) ?? row;

            if ((yield* db(Rows.loadRun(runId)))?.status === "cancelled")
              return yield* settle(run, now, { status: "cancelled" });

            if (large !== undefined)
              return yield* settle(run, now, {
                status: "failed",
                error: { tag: "TooLarge", message: large, json: null },
              });
            let evaluated = Rows.spec(now);
            build = evaluated.build ?? build;

            if (build.drv === null) {
              // The run's evaluation failed: this build evaluates its attribute alone, still as plan work.
              // On this host: what failed together, here or on an agent, may fail alone there too.
              const alone = yield* evaluateLocally(
                run,
                now,
                stepJob({
                  inputs: {},
                  evaluate: { builds: [{ name, attr: build.attr }], planned: [] },
                }),
                spec.critical === true,
              );

              if (stopped(alone)) return yield* settle(run, now, { status: "cancelled" });

              if (alone.result._tag === "Evaluated")
                yield* applyEvaluated(run, alone.result, alone.records, alone.pools);
              evaluated = Rows.spec((yield* db(Rows.loadStep(runId, name))) ?? now);
              build = evaluated.build ?? build;

              if (build.drv === null) {
                const message = `${build.attr} did not evaluate`;

                // An evaluation that ended without an answer, such as one killed, failed for its host, not
                // for the code: the merge queue runs a train again for that rather than halving it.
                if (alone.result._tag === "Died" || alone.result._tag === "Lost")
                  return yield* settle(run, now, {
                    status: "died",
                    error: { tag: "Died", message: `${message}: ${why(alone.result)}`, json: null },
                  });

                const large =
                  alone.result._tag === "Evaluated" ? alone.result.tooLarge[name] : undefined;

                const error =
                  alone.result._tag !== "Evaluated"
                    ? why(alone.result)
                    : (alone.result.errors?.[name] ?? "it threw");

                return yield* settle(run, now, {
                  status: "failed",
                  error:
                    large === undefined
                      ? { tag: "EvaluationFailed", message: `${message}: ${error}`, json: null }
                      : { tag: "TooLarge", message: large, json: null },
                });
              }
            }

            // An output that exists settles at once, without waiting for the builds it uses, as a build the
            // plan evaluated does (Workflow `ready`).
            if (build.out !== null && (yield* available(build.out))) {
              yield* share(run, name, build.out);

              return yield* settle(run, now, {
                status: "reused",
                value: build.out,
                key: build.drv,
              });
            }

            // The uses its evaluation's worker found as it went stay out of the plan (`applyEvaluated`): it
            // waits for them until one didn't pass or the evaluation ended, whose result may drop one, such as
            // a use the worker found before it got the build between them. Only the plan's, which that result
            // adds to, can block it.
            const provisional = yield* Effect.raceFirst(
              unpassed([...evaluated.needs, ...found]).pipe(
                Effect.map((failed) => (failed.length === 0 ? "passed" : "failed")),
              ),
              Deferred.await(result).pipe(Effect.as("evaluated")),
            );

            if (provisional !== "passed") yield* Deferred.await(result);
          }

          const { drv, system } = build;

          // Another run builds the same derivation right now, such as the run this one replaced: this build
          // waits for it without a slot and takes its output, or builds itself if it stopped or failed.
          while (drv !== null && builds.has(drv)) {
            yield* waiting(runId, name, "another run's build of the same derivation");

            const ended = yield* depending(
              Effect.raceFirst(
                builds.landing([drv]).pipe(Effect.as(false)),
                Effect.raceFirst(
                  Deferred.await(cancelSignal(runId)),
                  Deferred.await(supersedeSignal(runId)),
                ).pipe(Effect.as(true)),
              ),
            );

            yield* waiting(runId, name, null);

            if (ended) return yield* settle(run, row, { status: "cancelled" });

            if (build.out !== null && (yield* available(build.out))) {
              yield* share(run, name, build.out);

              return yield* settle(run, row, { status: "reused", value: build.out, key: drv });
            }
          }

          // A rerun of a run that ended has no roots left; one the plan made holds already.
          if (drv !== null) yield* rootDerivations(run, [drv]);

          // The step, when one of the plan's uses as they are now didn't pass. A result adds to them after
          // this step began: one that landed while it checked its cache, waited for another run's build or
          // rooted, or after a report gave it its derivation before it started. Asked again before each
          // retry. One that lands while the job waits for a slot, is sized or falls back from an agent goes
          // unseen, and Nix builds that use inside it.
          const blocked = Effect.gen(function* () {
            const latest = (yield* db(Rows.loadStep(runId, name))) ?? row;

            return (yield* unpassed(Rows.spec(latest).needs)).length > 0 ? latest : undefined;
          });

          // A worker a restart left building it started before any use could hold it: it's taken back.
          const running = jobs
            .adopted()
            .some(
              (a) =>
                a.spec._tag === "Step" &&
                a.spec.run.id === runId &&
                a.spec.step === name &&
                a.spec.evaluate === undefined,
            );

          const held = running ? undefined : yield* blocked;

          if (held !== undefined) return yield* settle(run, held, { status: "blocked" });

          let asked: number | undefined;

          /** When the build's first job asked for a slot, whose place its retries keep (Slots `since`). */
          const since = () => (asked ??= Date.now());

          const here = (): Effect.Effect<Executed> =>
            Effect.gen(function* () {
              return yield* execute(
                run,
                row,
                () => stepJob({ derivation: drv }),
                {
                  slots: buildSlots(system),
                  what:
                    system === null || system === config.system
                      ? "a build slot"
                      : `a build slot for ${system}`,
                  // Sized only when it would wait: the order of the queue is all it changes.
                  expected:
                    drv === null ||
                    buildSlots(system).waitsFor({
                      project: run.project,
                      expected,
                      run: run.created_at,
                      critical: spec.critical === true,
                    }) === null
                      ? expected
                      : yield* buildExpected(run, name, drv, expected),
                  action: false,
                  shard: null,
                  workspace: false,
                  // A build that reserves on an agent runs on that agent's host (`Nix.build`'s `reserve`):
                  // its reserve is this host's memory unless that agent is known to run elsewhere. Any
                  // other build may build here, at the fallback.
                  memory:
                    build.reserve === undefined
                      ? null
                      : elsewhere(build.reserve.agent)
                        ? 0
                        : build.reserve.memory,
                  ...(drv === null
                    ? {}
                    : {
                        flies: drv,
                        stops: stopsBuild(
                          run.project,
                          drv,
                          () => buildSlots(system).usage().waiting,
                        ),
                      }),
                  ...(build.reserve === undefined ? {} : { reserve: build.reserve }),
                  since: since(),
                },
                collect,
              );
            });

          // The agent's worker fetches what local workers read from disk, like any agent's.
          const remote = {
            ...info,
            flake: "",
            mirror: `${config.url.replace(/\/$/, "")}/git/${run.project}.git`,
            mirrors: {},
            pipelineDir: "",
            system: system ?? config.system,
          };

          const on = (derivation: string, offload: boolean) =>
            execute(
              run,
              row,
              () => stepJob({ run: remote, derivation }),
              {
                slots: slots.agents,
                what: "an agent's build slot",
                expected,
                action: false,
                shard: null,
                workspace: false,
                platform: system ?? config.system,
                build: derivation,
                offload,
                ...(build.prefer === undefined ? {} : { prefer: [build.prefer] }),
                since: since(),
                flies: derivation,
                // Only a build its agent can take: one of the same pool.
                stops: stopsBuild(run.project, derivation, () =>
                  agents.waitingBuilds(system ?? config.system, poolOf(run)),
                ),
              },
              collect,
            );

          const log = (text: string) =>
            logTo(
              run,
              name,
              row.span_id,
              null,
            )({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

          /**
           * Builds where `builder` says: on an agent, whose worker publishes the outputs to the binary cache before
           * it passes, or here. What goes wrong on the agent other than the build itself, such as an agent that
           * went away or a cache that lacks the output after all, builds here instead.
           */
          const once = () =>
            Effect.gen(function* () {
              // A build a restart left running goes on where it ran, though its agent may not be back yet.
              const resumed = jobs
                .adopted()
                .find(
                  (a) =>
                    a.spec._tag === "Step" &&
                    a.spec.run.id === runId &&
                    a.spec.step === name &&
                    a.spec.evaluate === undefined,
                );

              const where =
                drv === null
                  ? null
                  : resumed !== undefined
                    ? resumed.placement === null
                      ? null
                      : "wait"
                    : builder(run, system, build.reserve);

              if (drv === null || where === null) return yield* here();
              const r = yield* on(drv, where === "offload");

              if (stopped(r)) return r;

              // No agent took it: none had a build slot left once it came to it, or the last that builds its
              // system left while it waited.
              if (r.startedAt === null && r.result._tag === "Lost") {
                if (where === "wait")
                  yield* log(
                    `no agent that builds ${system} is around any more, so it builds here`,
                  );

                return yield* here();
              }

              const out = r.result._tag === "Passed" ? r.result.value : null;

              const failure =
                r.result._tag === "Died" || r.result._tag === "Lost"
                  ? r.result.message.split("\n")[0]
                  : typeof out === "string" && !(yield* cached(out))
                    ? `the binary cache doesn't have ${out}, which the agent built`
                    : null;

              if (failure === null) return { ...r, agent: true as const };
              yield* log(`on the agent: ${failure}, so it builds here`);

              return yield* here();
            });

          // A build the controller restarted in the middle of goes on from the attempt it was at.
          let attempt = Math.max(1, row.attempts);
          let r: Executed & { readonly agent?: true } = yield* once();

          // An infrastructure failure, such as a builder that couldn't be reached, gets more attempts, each
          // after a wait without a slot. The step fails only once the last attempt failed the same way.
          for (const wait of infrastructureRetries.slice(attempt - 1)) {
            if (stopped(r) || r.result._tag !== "Failed" || r.result.tag !== "Infrastructure")
              break;
            attempt++;
            // The worker's Calder.Infrastructure, as Values encodes it.
            const failure = Values.decode(r.result.error) as { readonly cause?: unknown } | null;
            const cause = typeof failure?.cause === "string" ? failure.cause : r.result.message;

            const text =
              `${cause}; an infrastructure failure, so it runs again in ${Duration.format(Duration.fromInputUnsafe(wait))} ` +
              `(attempt ${attempt} of ${infrastructureRetries.length + 1})`;

            yield* logTo(
              run,
              name,
              row.span_id,
              null,
            )({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });
            yield* db(sql`update steps set status = 'queued', waiting = ${`another attempt after an infrastructure failure: ${cause}`},
            attempts = max(attempts, ${attempt}) where run_id = ${runId} and name = ${name}
            and status in ('pending', 'queued', 'running')`);
            yield* publishStep(runId, name);

            const ended = yield* Effect.raceFirst(
              Deferred.await(cancelSignal(runId)),
              Deferred.await(supersedeSignal(runId)),
            ).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.succeed(false) }),
            );

            if (ended) return yield* settle(run, row, { status: "cancelled" });
            const heldNow = yield* blocked;

            if (heldNow !== undefined) return yield* settle(run, heldNow, { status: "blocked" });
            r = yield* once();
          }

          if (stopped(r)) return yield* settle(run, row, { status: "cancelled" });

          // An agent's build is in the binary cache already (`once`).
          if (r.result._tag === "Passed" && typeof r.result.value === "string" && !r.agent)
            yield* share(run, name, r.result.value);

          return yield* settle(
            run,
            row,
            fromResult(r.result, r.usage, { attempts: Math.max(collect.attempts, attempt) }),
          );
        }

        if (spec.setup !== null) {
          const { deps, platform, systems = [] } = spec.setup;

          const turned = yield* refusal(run, name, platform);

          if (turned !== null) return yield* settle(run, row, turned);

          // A portable setup goes where its tasks may go, like them (`placed`): to an agent with room, or
          // to the first that frees up while it waits here. Its tasks then prefer that agent, which keeps
          // the prepared workspace; elsewhere a task prepares its own. Waiting for this host's two task
          // slots alone, a pnpm install waited 36 minutes on average to run for one.
          const executed = yield* once(
            `${poolOf(run)}/${run.project}/${platform ?? config.system}/${deps}`,
            run,
            name,
            Rows.spec(row).critical === true,
            (raised, urgent) =>
              placed(
                run,
                row,
                info,
                platform,
                null,
                (p, since) =>
                  execute(
                    run,
                    row,
                    (ws) => stepJob({ run: p.where, workspace: ws, deps }),
                    {
                      slots: p.remote ? slots.agents : slots.tasks,
                      what: p.remote ? "an agent's slot" : "a task slot",
                      // Every task of the run waits for it.
                      expected: 0,
                      action: false,
                      shard: null,
                      workspace: true,
                      platform: p.platform,
                      remote: p.remote,
                      offload: p.offload,
                      systems: p.systems,
                      spill: p.spill,
                      gone: p.gone,
                      memory: p.memory,
                      prefer: preferred(run, deps),
                      prepared: prepares(run, deps),
                      raised,
                      since,
                    },
                    collect,
                  ),
                { setup: true, systems, urgent },
              ),
          ).pipe(Effect.map(({ executed, reused }) => ({ ...executed, reused })));

          const { reused } = executed;

          if (stopped(executed)) return yield* settle(run, row, { status: "cancelled" });

          const settled = fromResult(executed.result, executed.usage, {
            attempts: collect.attempts,
          });

          const fresh =
            executed.result._tag === "Passed" &&
            (executed.result.value as { readonly fresh?: boolean } | null)?.fresh === true;

          // Nothing ran when a prepared copy existed or another run prepared it.
          return yield* settle(
            run,
            row,
            settled.status === "passed" && (reused || !fresh)
              ? { status: "reused", key: deps }
              : settled,
          );
        }

        if (spec.action !== null) {
          const granted = grant(run, name, spec.action.secrets, run.trust === "trusted");

          if ("refused" in granted) return yield* settle(run, row, granted.refused);
          const { secrets } = granted;

          const lease = spec.action.deploy ? leaseKeyOf(run, undefined) : undefined;
          const again = yield* fromRerun(run, name, { inputs }, { secrets, lease });

          if (again !== undefined) return yield* settle(run, row, again);
          // A same-repo pull request's preview action, such as one that waits for the preview's readiness,
          // runs as a trusted job for the network, but keeps the pull request's trust and services.
          const event = JSON.parse(run.event) as Domain.Event;

          const preview =
            spec.action.preview === true &&
            run.trust === "pr" &&
            run.fork === 0 &&
            event._tag === "PullRequest" &&
            event.fork === false;

          const r = yield* execute(
            run,
            row,
            () => stepJob({ secrets }),
            {
              slots: slots.actions,
              what: "an action slot",
              expected,
              action: true,
              deploy: spec.action.deploy,
              memory: yield* expectedMemory(run, name),
              shard: null,
              workspace: false,
              ...(preview ? { pool: "trusted" as const } : {}),
            },
            collect,
          );

          return yield* settle(
            run,
            row,
            fromResult(r.result, r.usage, { attempts: collect.attempts }),
          );
        }

        if (spec.deploy !== undefined && spec.deploy !== null) {
          const deploy = spec.deploy;
          const system = inputs[deploy.system];
          const path = system?._tag === "Passed" ? system.value : null;

          const refused =
            typeof path !== "string" || hashOf(path) === undefined
              ? `${deploy.system} has no store path for ${deploy.host}`
              : deployRefusal(
                  config.agents?.deploys ?? {},
                  { project: run.project, provenance: poolOf(run) },
                  deploy.host,
                );

          // A refusal needs the pipeline or the controller's config changed, so no rerun retries it (Delivery).
          if (refused !== undefined || typeof path !== "string")
            return yield* settle(run, row, {
              status: "failed",
              error: { tag: "DeployRefused", message: refused ?? "", json: null },
            });

          const log = logTo(run, name, row.span_id, null);

          const say = (text: string) =>
            log({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

          const noUsage = { cpuSeconds: null, memoryPeakBytes: null };

          if (deploy.trial === true) {
            const again = yield* fromRerun(
              run,
              name,
              { inputs },
              { secrets: {}, lease: undefined },
            );

            if (again !== undefined) return yield* settle(run, row, again);

            const result = yield* hosts.trial({
              host: deploy.host,
              system: path,
              probes: deploy.probes,
              run: run.id,
              step: name,
              publish: publishSystem(run, deploy.host, path),
              onEvent: log,
              onStart: markRunning(run, name),
              onWaiting: (reason) => waiting(run.id, name, reason),
              stop: stopping(run),
            });

            return yield* settle(
              run,
              row,
              result === null
                ? { status: "cancelled" }
                : fromResult(result, noUsage, { attempts: 1 }),
            );
          }

          // The step's job from a controller before promotions, which a restart adopted, such as the deploy
          // of srv-2 whose switch restarted the controller into this one: its worker's result stands, unless
          // it never started or was lost, as the old path then ran it again.
          const before = jobs
            .adopted()
            .find(
              (a) => a.spec._tag === "Step" && a.spec.run.id === run.id && a.spec.step === name,
            );

          if (before !== undefined) {
            yield* markRunning(run, name);
            const done = yield* jobs.reattach(before.id, log, undefined, true);

            if (done.result !== notStarted && done.result._tag !== "Lost")
              return yield* settle(run, row, fromResult(done.result, done.usage, { attempts: 1 }));
          }

          const again = yield* fromRerun(
            run,
            name,
            { inputs },
            { secrets: {}, lease: undefined, promotes: deploy.host },
          );

          if (again !== undefined) return yield* settle(run, row, again);

          if (deploy.promote === true) yield* markRunning(run, name);
          const pin = pinName(`host-${deploy.host}`);

          // The cache drops what it was sent after about a day, too soon for a host away longer, such as a
          // sleeping laptop: 9 of mbp's 10 dead deploys from 30 Nov to 14 Dec couldn't fetch their system.
          const pinned = (system: string) =>
            Effect.gen(function* () {
              const pinning = Date.now();

              const failed = yield* cache.pin(pin, system).pipe(
                Effect.flatMap((kept) =>
                  // A controller that only reads the cache pins nothing.
                  kept
                    ? say(
                        `the binary cache keeps ${system} as ${pin} (${Duration.format(Duration.millis(Date.now() - pinning))})`,
                      )
                    : Effect.void,
                ),
                Effect.as(undefined),
                Effect.catch((reason) => Effect.succeed(reason)),
              );

              if (failed === undefined) return undefined;
              const message = `keeping ${system} in the binary cache as ${pin} failed: ${failed.reason}`;

              const inThisStore = deploy.host === config.host;

              if (!failed.served && !inThisStore) return message;
              yield* say(
                `${message}; it deploys anyway, and the cache keeps the system only for its retention`,
              );

              return undefined;
            });

          // Only a default branch's run deploys a host (`deployRefusal`).
          const branch = run.branch;

          const { stale, unsure, begin } =
            branch === null
              ? { stale: Effect.undefined, unsure: Effect.undefined, begin: Effect.undefined }
              : Landing.current(
                  { ...run, branch, event: JSON.parse(run.event) as Domain.Event, step: name },
                  { hosting, mirror, repo: repoOf(run.project) },
                );

          const said = Effect.map((why: string | undefined) =>
            why === undefined ? undefined : `${why}, so this run doesn't deploy`,
          );

          const promoted = yield* hosts.promote({
            host: deploy.host,
            system: path,
            probes: deploy.probes,
            project: run.project,
            run: { id: run.id, number: run.number, revision: run.sha },
            step: name,
            stale: said(stale).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            unsure: said(unsure).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            begin: said(begin).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            pin: pinned,
            stop: stopping(run),
          });

          switch (promoted._tag) {
            case "Stopped":
              return yield* settle(run, row, { status: "cancelled" });
            case "Unpinned":
              return yield* settle(run, row, {
                status: "died",
                error: { tag: "Died", message: promoted.reason, json: null },
              });
            case "Skipped":
              yield* say(promoted.reason);
              yield* db(Landing.giveWay(run.id));

              return yield* settle(run, row, fromResult(promoted, noUsage));
            case "Promoted":
              break;
          }

          yield* say(`${deploy.host}'s generation ${promoted.generation} is ${path}`);

          if (deploy.promote === true)
            return yield* settle(
              run,
              row,
              fromResult(
                {
                  _tag: "Passed",
                  value: Values.encode(
                    Deploy.Promoted.make({
                      host: deploy.host,
                      generation: promoted.generation,
                      system: path,
                    }),
                  ),
                  outputs: {},
                  key: null,
                },
                noUsage,
                { attempts: 1 },
              ),
            );

          const result = yield* hosts.applied({
            host: deploy.host,
            generation: promoted.generation,
            onStart: markRunning(run, name),
            onWaiting: (reason) => waiting(run.id, name, reason),
            stop: stopping(run),
          });

          // A newer run's generation went to the host instead.
          if (result?._tag === "Skipped") yield* db(Landing.giveWay(run.id));

          return yield* settle(
            run,
            row,
            result === null
              ? { status: "cancelled" }
              : fromResult(result, noUsage, { attempts: 1 }),
          );
        }

        const task = spec.task!;
        const values = interpolated(task, byName);
        const prepared = ready(run, row, setups);

        if (task.each !== null)
          return yield* eachTask(run, row, task, task.each, values, {
            reuse,
            info,
            stepJob,
            collect,
            prepared,
          });
        const count = task.shards ?? 1;

        const shardKeys =
          count === 1
            ? [taskKey(task.keyBase, values, null)]
            : Array.from({ length: count }, (_, i) =>
                taskKey(task.keyBase, values, { index: i + 1, count }),
              );

        const key = count === 1 ? shardKeys[0]! : sha256(shardKeys);
        yield* db(sql`update steps set key = ${key} where run_id = ${runId} and name = ${name}`);
        // A same-repo pull request grants a preview task its secrets. It then runs as a trusted job: in
        // the trusted pool, whose network and home it needs. It stays on this host, which already holds
        // the secrets: an agent takes a pull request's jobs in its pull-request sandbox.
        const event = JSON.parse(run.event) as Domain.Event;

        const preview =
          task.preview === true &&
          run.trust === "pr" &&
          run.fork === 0 &&
          event._tag === "PullRequest" &&
          event.fork === false;

        const granted = grant(run, name, task.secrets, run.trust === "trusted" || preview);

        if ("refused" in granted) return yield* settle(run, row, granted.refused);
        const { secrets } = granted;
        const reaching = reachOf(run, name, preview ? [] : (task.reach ?? []));

        if ("refused" in reaching) return yield* settle(run, row, reaching.refused);
        const { reach } = reaching;

        const lease = Rows.leased(task) ? leaseKeyOf(run, task.lease) : undefined;
        const again = yield* fromRerun(run, name, { key }, { secrets, lease });

        if (again !== undefined) return yield* settle(run, row, again);

        const reusable = Rows.reusable(spec, reuse);
        const takes = Trust.reusable(poolOf(run), "result", reuse);

        // A deploy takes a result only of the run that last held its step's lease, however that run ended, and
        // none while a build of another key runs or records its outcome: after A, a B that failed or was
        // cancelled halfway, and back to A, A's earlier result isn't what its target has, or will have.
        const current =
          lease === undefined
            ? sql``
            : sql`and run_id = (select r.id from lease_steps l join runs r on r.project = ${run.project} and r.number = l.run
              where l.project = ${lease} and l.step = ${name})
              and not exists (select 1 from steps o join runs on runs.id = o.run_id
              where runs.project = ${run.project} and o.name = ${name} and o.status in ('queued', 'running') and o.started_at is not null and o.key != ${key})`;

        const lookup = (k: string) =>
          db(sql<{
            run_id: string;
            value: string | null;
            outputs: string | null;
          }>`select run_id, value, outputs from results
          where key = ${k} and status = 'passed' and ${sql.in("provenance", takes)} and ${ofProject(run.project)} ${current}
          order by created_at desc limit 1`).pipe(
            // A result whose outputs left the store, such as one from before Calder kept them, is no use.
            Effect.map((rows) =>
              rows.find((hit) =>
                Object.values(JSON.parse(hit.outputs ?? "{}") as Record<string, string>).every(
                  (path) => existsSync(path),
                ),
              ),
            ),
          );

        const target = lease === run.project ? defaultBranchOf(run.project) : undefined;

        /**
         * The result the step takes instead of running. A default branch's deploy begins with that as with a
         * lease (Landing `begin`): its target is at this revision now, so no older run deploys after it.
         */
        const take =
          target !== undefined
            ? db(
                sql.withTransaction(
                  Effect.gen(function* () {
                    const hit = yield* lookup(key);

                    if (hit === undefined) return undefined;
                    const asking = { ...run, branch: target, event, step: name };
                    const why = yield* Landing.begin(asking);

                    return why === undefined ? hit : undefined;
                  }),
                ),
              )
            : lookup(key);

        const reused = (hit: {
          run_id: string;
          value: string | null;
          outputs: string | null;
        }): Settled => ({
          status: "reused",
          value: hit.value === null ? null : JSON.parse(hit.value),
          outputs: JSON.parse(hit.outputs ?? "{}") as Record<string, string>,
          key,
          reusedFrom: hit.run_id,
        });

        if (reusable) {
          const flights = flightsOf(run.project);
          const producing = shardKeys.some((k) => flights.has(k));
          let hit = yield* take;

          // Another run's job makes it right now, or made it while this one looked: wait for it before
          // refusing a platform or preparing setups for nothing. Not for a worker this step adopted, whose
          // key its own claim holds.
          if (
            hit === undefined &&
            !adoptedClaims.has(`${runId}\0${name}`) &&
            (producing || shardKeys.some((k) => flights.has(k)))
          ) {
            if (!(yield* landed(run, shardKeys)))
              return yield* settle(run, row, { status: "cancelled" });
            hit = yield* take;
          }

          if (hit !== undefined) return yield* settle(run, row, reused(hit));
        }

        const sharded = count > 1;

        // Shards that passed with the same key before don't run again.
        const shardHits: Array<Effect.Success<ReturnType<typeof lookup>>> =
          reusable && sharded
            ? yield* Effect.forEach(shardKeys, lookup)
            : shardKeys.map(() => undefined);

        // Rooted first, as in `recordShard`: the sweep may have let go of outputs that are still in the store.
        const reusedShard = (i: number) =>
          Outputs.rooting.withPermits(1)(
            Effect.andThen(
              keep(reused(shardHits[i]!).outputs),
              db(sql`insert or replace into shards (run_id, step, shard, key, status, reused_from)
              values (${runId}, ${name}, ${i + 1}, ${shardKeys[i]!}, 'reused', ${shardHits[i]!.run_id})`),
            ),
          );

        for (const [i, hit] of shardHits.entries()) if (hit !== undefined) yield* reusedShard(i);

        const perShard = sharded
          ? ((yield* estimates.shards(run.project)).get(name) ?? expected)
          : expected;

        const withdraw = Deferred.makeUnsafe<void>();
        let failed = false;
        let pending = shardHits.flatMap((hit, i) => (hit === undefined ? [i + 1] : []));

        // Where it can run matters only for shards that run: one whose shards all passed before is reused.
        if (pending.length > 0) {
          // A preview's secrets stay on this host, so one of another platform has nowhere to run.
          if (preview && task.platform !== null && task.platform !== config.system) {
            return yield* settle(run, row, {
              status: "died",
              error: {
                tag: "Died",
                message: `a preview task gets secrets, which stay on ${config.system}, so it can't run on ${task.platform}`,
                json: null,
              },
            });
          }

          // Nor one that runs on agents only (Task `offload: "always"`).
          if (preview && task.agentsOnly === true) {
            return yield* settle(run, row, {
              status: "died",
              error: {
                tag: "Died",
                message: `a preview task gets secrets, which stay on ${config.system}, so it can't run on agents only`,
                json: null,
              },
            });
          }

          const turned = yield* refusal(run, name, task.platform);

          if (turned !== null) return yield* settle(run, row, turned);
        }

        const instead = pending.length === 0 ? null : yield* prepared;

        if (instead !== null) return yield* settle(run, row, instead);

        // The keys are taken once the setups are ready, and their results looked up again: another run that
        // looked meanwhile waits for this one instead of finding nothing and running them too, and none holds
        // a key while it waits for a setup. Each is let go once its result is recorded.
        const claimed =
          pending.length === 0
            ? undefined
            : yield* claimFor(
                run,
                name,
                pending.map((i) => shardKeys[i - 1]!),
                reusable,
              );

        if (pending.length > 0 && claimed === undefined)
          return yield* settle(run, row, { status: "cancelled" });

        if (reusable && claimed !== undefined) {
          if (!sharded) {
            const hit = yield* take;

            if (hit !== undefined) {
              yield* claimed.release();

              return yield* settle(run, row, reused(hit));
            }
          } else {
            for (const index of pending) {
              shardHits[index - 1] = yield* lookup(shardKeys[index - 1]!);

              if (shardHits[index - 1] === undefined) continue;
              yield* reusedShard(index - 1);
              yield* claimed.release([shardKeys[index - 1]!]);
            }

            pending = pending.filter((index) => shardHits[index - 1] === undefined);
          }
        }

        const shards = yield* Effect.forEach(
          pending,
          (index) =>
            Effect.gen(function* () {
              const r = yield* placed(
                run,
                row,
                info,
                task.platform,
                sharded ? index : null,
                (p, since) =>
                  execute(
                    run,
                    row,
                    (ws) =>
                      stepJob({
                        run: preview ? { ...p.where, trust: "trusted" } : p.where,
                        workspace: ws,
                        secrets,
                        shard: sharded ? { index, count } : null,
                        deps: task.deps,
                      }),
                    {
                      slots: p.remote ? slots.agents : slots.tasks,
                      what: p.remote ? "an agent's slot" : "a task slot",
                      expected: perShard,
                      ...(preview ? { pool: "trusted" as const } : {}),
                      // A deploy, as an action's (Rows `deploys`), such as a store build, which stops for
                      // a supersede only once a run that goes on builds another key in its place.
                      ...(Rows.leased(task)
                        ? { deploy: true, stops: db(Rows.builtInstead(run, name, key)) }
                        : {}),
                      ...(reach.length === 0 ? {} : { reach }),
                      action: false,
                      shard: sharded ? index : null,
                      workspace: true,
                      platform: p.platform,
                      remote: p.remote,
                      offload: p.offload,
                      systems: p.systems,
                      spill: p.spill,
                      gone: p.gone,
                      memory: p.memory,
                      prefer: preferred(run, task.deps),
                      prepared: prepares(run, task.deps),
                      withdraw,
                      raised: claimed!.raised,
                      since,
                    },
                    collect,
                  ),
                {
                  here: task.offload === false || preview,
                  systems: task.systems ?? [],
                  agents: reach.length > 0 || task.agentsOnly === true,
                },
              );

              if (!sharded) return r;

              // A shard that stopped makes no result: another run may take its key at once.
              if (stopped(r)) {
                yield* claimed!.release([shardKeys[index - 1]!]);

                return r;
              }

              yield* recordShard(run, name, index, shardKeys[index - 1]!, r);
              yield* claimed!.release([shardKeys[index - 1]!]);

              if (r.result._tag !== "Passed" && !failed) {
                // Shards still waiting stay out of it; running ones finish, so a rerun repeats only what failed.
                failed = true;
                yield* Deferred.succeed(withdraw, undefined);
                yield* status(
                  run,
                  `calder/${name}`,
                  "failure",
                  `shard ${index} of ${count} failed; the running shards finish first`,
                );
              }

              return r;
            }),
          { concurrency: "unbounded" },
        );

        // Withdrawn shards without a failure mean the run was replaced.
        if (
          shards.some((r) => "cancelled" in r) ||
          (!failed && shards.some((r) => "withdrawn" in r))
        ) {
          return yield* settle(
            run,
            row,
            { status: "cancelled" },
            claimed?.release() ?? Effect.void,
          );
        }

        const ran = shards.filter((r) => !("withdrawn" in r));

        const usage: Usage = {
          cpuSeconds: ran.reduce((sum, r) => sum + (r.usage.cpuSeconds ?? 0), 0),
          memoryPeakBytes: Math.max(0, ...ran.map((r) => r.usage.memoryPeakBytes ?? 0)),
        };

        const failure = ran.find((r) => r.result._tag !== "Passed");

        if (failure !== undefined)
          return yield* settle(
            run,
            row,
            {
              ...fromResult(failure.result, usage, {
                attempts: collect.attempts,
                tests: collect.tests,
              }),
              key,
            },
            claimed?.release() ?? Effect.void,
          );
        const first = shardHits[0];

        if (ran.length === 0 && first !== undefined) return yield* settle(run, row, reused(first));

        // A sharded step's value is its first shard's.
        const { value, outputs } =
          first === undefined ? fromResult(ran[0]!.result, usage) : reused(first);

        return yield* settle(
          run,
          row,
          {
            status: "passed",
            value,
            ...(outputs === undefined ? {} : { outputs }),
            key,
            usage,
            attempts: collect.attempts,
            tests: collect.tests,
          },
          claimed?.release() ?? Effect.void,
        );
      }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logError(`step ${name} of ${runId} crashed`, cause);
            const run = yield* db(Rows.loadRun(runId));
            const row = yield* db(Rows.loadStep(runId, name));

            if (run === undefined || row === undefined) return "died" as const;

            return yield* settle(run, row, {
              status: "died",
              error: {
                tag: "Died",
                message: `Calder failed to run the step: ${String(cause)}`,
                json: null,
              },
            });
          }),
        ),
      );

    type TaskSpec = NonNullable<PlannedStep["task"]>;

    /**
     * The Nix versions of the hosts that may run the task now: this one's, and what the last task on each
     * connected agent said. While no such agent is connected, as after a restart or while the tower sleeps,
     * every agent's last version counts, so waiting for one reruns nothing.
     */
    const nixVersions = (run: Rows.RunRow, task: TaskSpec) =>
      Effect.gen(function* () {
        const foreign = task.platform !== null && task.platform !== config.system;
        const to = foreign ? [task.platform!] : [config.system, ...(task.systems ?? [])];

        const able = agents
          .usage()
          .filter((a) => (a.connected || a.graced) && kin(a, poolOf(run), to))
          .map((a) => a.name);

        const theirs =
          !foreign && task.offload === false
            ? []
            : yield* db(sql<{ version: string }>`select distinct version from agent_nix
                ${able.length === 0 ? sql`` : sql`where ${sql.in("agent", able)}`}`);

        const here =
          foreign || task.agentsOnly === true ? undefined : (ranHere ?? (yield* nixHere)?.nix);

        return [
          ...new Set([...theirs.map((t) => t.version), ...(here === undefined ? [] : [here])]),
        ].toSorted();
      });

    /** What a file that may call the host's Nix is recorded under: its key and the version it ran with. */
    const nixKey = (key: string, version: string) => sha256({ key, nix: version });

    /**
     * A task with `each`: where the run may reuse the task, files whose key passed before don't run,
     * except `always` files. The rest run in up to `shards` jobs split by their recorded durations; files
     * that fail run once more, and a pass then counts as flaky. A nightly run without reuse checks that
     * the keys still cover what files read.
     *
     * A file that may call the host's Nix (`nix`) is recorded under the version it ran with, and a result
     * under any version of `nixVersions` counts. So while a Nix upgrade reaches one host after another,
     * nothing runs again because the hosts differ, and each file runs once more after the last old one.
     */
    const eachTask = (
      run: Rows.RunRow,
      row: Rows.StepRow,
      task: TaskSpec,
      each: NonNullable<TaskSpec["each"]>,
      values: Record<string, unknown>,
      context: {
        readonly reuse: PlanSpec["reuse"];
        readonly info: RunInfo;
        readonly stepJob: (extra: Partial<Extract<Job, { _tag: "Step" }>>) => Job;
        readonly collect: { tests: Array<HeardTest>; attempts: number };
        /** Waits for the task's setups; how the task settles instead, if it can't run. */
        readonly prepared: Effect.Effect<Settled | null>;
      },
    ) =>
      Effect.gen(function* () {
        const keys = new Map(
          each.map((e) => [
            e.file,
            task.interpolates.length === 0 ? e.key : taskKey(e.key, values, null),
          ]),
        );

        const callsNix = new Set(each.filter((e) => e.nix === true).map((e) => keys.get(e.file)!));

        // The step's key names the versions too, or a break by an upgrade would look like a flaky task.
        const key = sha256([
          ...keys.values(),
          ...(callsNix.size === 0 ? [] : yield* nixVersions(run, task)),
        ]);

        yield* db(
          sql`update steps set key = ${key} where run_id = ${run.id} and name = ${row.name}`,
        );
        const granted = grant(run, row.name, task.secrets, run.trust === "trusted");

        if ("refused" in granted) return yield* settle(run, row, granted.refused);
        const { secrets } = granted;

        const lease = Rows.leased(task) ? leaseKeyOf(run, task.lease) : undefined;
        const again = yield* fromRerun(run, row.name, { key }, { secrets, lease });

        if (again !== undefined) return yield* settle(run, row, again);
        const reusable = Rows.reusable(Rows.spec(row), context.reuse);
        const takes = Trust.reusable(poolOf(run), "result", context.reuse);

        const passed = new Map<string, string>();

        const look = (wanted: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            // Read anew: a file waited for may have run where nothing had said the version yet.
            const versions = wanted.some((k) => callsNix.has(k))
              ? yield* nixVersions(run, task)
              : [];

            const recorded = new Map(
              wanted.flatMap((k) =>
                callsNix.has(k)
                  ? versions.map((v) => [nixKey(k, v), k] as const)
                  : [[k, k] as const],
              ),
            );

            const names = [...recorded.keys()];

            for (let i = 0; i < names.length; i += 400) {
              // The `+` keeps SQLite on the keys' index: with several keys it would walk all of the project's
              // files (`file_results_file`). A file that passed only on its second try proves nothing for a
              // later run, which runs it again.
              const hits = yield* db(sql<{
                key: string;
                run_id: string;
              }>`select key, run_id from file_results
              where ${sql.in("key", names.slice(i, i + 400))} and status = 'passed'
                and ${sql.in("provenance", takes)} and +project = ${run.project}`);

              for (const hit of hits) passed.set(recorded.get(hit.key)!, hit.run_id);
            }
          });

        if (reusable) {
          const flights = flightsOf(run.project);
          const producing = new Set([...keys.values()].filter((k) => flights.has(k)));
          yield* look([...keys.values()]);

          // Files another run checks right now: wait for them before refusing a platform or preparing
          // setups for nothing.
          const inAir = [...keys.values()].filter(
            (k) => !passed.has(k) && (producing.has(k) || flights.has(k)),
          );

          if (inAir.length > 0) {
            if (!(yield* landed(run, inAir)))
              return yield* settle(run, row, { status: "cancelled" });
            yield* look(inAir);
          }
        }

        const missing = () =>
          each.filter((e) => e.always || !passed.has(keys.get(e.file)!)).map((e) => e.file);

        const allPassed = () =>
          settle(run, row, {
            status: "reused",
            value: null,
            key,
            reusedFrom: passed.values().next().value ?? null,
            files: { total: each.length, ran: 0, flaky: 0 },
          });

        let misses = missing();

        if (misses.length === 0) return yield* allPassed();

        const turned = yield* refusal(run, row.name, task.platform);

        if (turned !== null) return yield* settle(run, row, turned);
        const instead = yield* context.prepared;

        if (instead !== null) return yield* settle(run, row, instead);

        // Files another run checks right now are waited for rather than checked twice: their keys are taken
        // once the setups are ready (InFlight `claim`), looked up again, and let go once their outcomes are
        // recorded.
        const claimed = yield* claimFor(
          run,
          row.name,
          misses.map((f) => keys.get(f)!),
          reusable,
        );

        if (claimed === undefined) return yield* settle(run, row, { status: "cancelled" });

        if (reusable) {
          const before = misses;
          yield* look(before.map((f) => keys.get(f)!));
          misses = missing();
          yield* claimed.release(
            before.filter((f) => !misses.includes(f)).map((f) => keys.get(f)!),
          );

          if (misses.length === 0) return yield* allPassed();
        }

        const history = yield* db(sql<{
          file: string;
          duration_ms: number;
        }>`select file, duration_ms from (
          select file, duration_ms, row_number() over (partition by file order by created_at desc) as n
          from file_results where project = ${run.project} and step = ${row.name} and status != 'failed'
        ) where n <= 5`);

        const duration = Each.durations(
          history.map((h) => ({ file: h.file, durationMs: h.duration_ms })),
        );

        // Workers of the step a restart left running go on with the files they were given (Jobs `adopted`);
        // the files none of them checks are split anew, after their shards.
        const workers = jobs.adopted().flatMap((a) =>
          a.spec._tag === "Step" &&
          a.spec.run.id === run.id &&
          a.spec.step === row.name &&
          a.spec.shard !== null &&
          a.spec.files !== null
            ? [
                {
                  id: a.id,
                  index: a.spec.shard.index,
                  count: a.spec.shard.count,
                  files: a.spec.files,
                },
              ]
            : [],
        );

        // The job that ran failed files again reads the shards' outcomes, so it goes with them: a new one runs
        // those files again if they still fail.
        for (const w of workers) if (w.index > w.count) yield* jobs.abandon(w.id);
        const resumed = workers.filter((w) => w.index <= w.count);

        const taken = new Set(resumed.flatMap((b) => b.files));
        const rest = misses.filter((f) => !taken.has(f));
        const after = Math.max(0, ...resumed.map((b) => b.index));

        const bins = [
          ...resumed.map((b) => ({ ...b, ms: b.files.reduce((sum, f) => sum + duration(f), 0) })),
          ...(rest.length === 0
            ? []
            : Each.split(rest, duration, Math.max(1, (task.shards ?? 1) - resumed.length)).map(
                (b, i) => ({ ...b, index: after + i + 1 }),
              )),
        ];

        const count = Math.max(...bins.map((b) => b.index));

        // Failed files run again in a job that keeps the place their first ones had in the queues.
        const since = row.queued_at ?? Date.now();

        const job = (files: ReadonlyArray<string>, index: number, total: number, ms: number) =>
          Effect.gen(function* () {
            const mine = { tests: [] as Array<HeardTest>, attempts: 0 };

            const r = yield* placed(
              run,
              row,
              context.info,
              task.platform,
              index,
              (p, since) =>
                execute(
                  run,
                  row,
                  (ws) =>
                    context.stepJob({
                      run: p.where,
                      workspace: ws,
                      secrets,
                      shard: { index, count: total },
                      deps: task.deps,
                      files,
                    }),
                  {
                    slots: p.remote ? slots.agents : slots.tasks,
                    what: p.remote ? "an agent's slot" : "a task slot",
                    expected: ms,
                    ...(Rows.leased(task) ? { deploy: true } : {}),
                    action: false,
                    shard: index,
                    workspace: true,
                    platform: p.platform,
                    remote: p.remote,
                    offload: p.offload,
                    systems: p.systems,
                    spill: p.spill,
                    gone: p.gone,
                    memory: p.memory,
                    prefer: preferred(run, task.deps),
                    prepared: prepares(run, task.deps),
                    raised: claimed.raised,
                    since,
                  },
                  mine,
                ),
              {
                since,
                here: task.offload === false,
                systems: task.systems ?? [],
                agents: task.agentsOnly === true,
              },
            );

            context.collect.tests.push(...mine.tests);
            context.collect.attempts = Math.max(context.collect.attempts, mine.attempts);

            return { r, tests: mine.tests, files };
          });

        const outcomes = (done: {
          readonly r: { readonly result: JobResult };
          readonly tests: ReadonlyArray<HeardTest>;
          readonly files: ReadonlyArray<string>;
        }) => Each.outcomes(done.files, done.tests, done.r.result._tag === "Passed");

        const first = yield* Effect.forEach(bins, (b) => job(b.files, b.index, count, b.ms), {
          concurrency: "unbounded",
        });

        const jobOf = new Map(
          first.flatMap((d, i) => d.files.map((f) => [f, bins[i]!.index] as const)),
        );

        // Jobs that finished keep their results even when the run was cancelled or replaced meanwhile.
        const results = new Map(
          first.filter((d) => !stopped(d.r)).flatMap((d) => [...outcomes(d)]),
        );

        const ranWith = new Map(first.flatMap((d) => d.files.map((f) => [f, d.r.nix] as const)));

        const failing = [...results]
          .filter(([, o]) => o.status === "failed" || o.status === "unfinished")
          .map(([file]) => file);

        let retry: (typeof first)[number] | undefined;
        /** The second job failed where the first didn't finish, or for another reason: its failure is the step's then. */
        let failedAgain = false;
        const interrupted = first.some((d) => stopped(d.r));

        if (!interrupted && failing.length > 0 && failing.length <= 10) {
          retry = yield* job(
            failing,
            count + 1,
            count,
            failing.reduce((sum, f) => sum + duration(f), 0),
          );

          for (const [file, o] of stopped(retry.r) ? [] : outcomes(retry)) {
            if (o.status === "passed" || o.status === "flaky") {
              results.set(file, {
                ...o,
                status: results.get(file)?.status === "unfinished" ? o.status : "flaky",
              });
              ranWith.set(file, retry.r.nix);
            } else if (
              (o.status === "failed" && results.get(file)?.status === "unfinished") ||
              (o.status === "unknown" && retry.r.result._tag === "Failed")
            ) {
              results.set(file, o);
              ranWith.set(file, retry.r.nix);
              failedAgain = true;
            }
          }
        }

        const flaky = [...results].filter(([, o]) => o.status === "flaky").map(([file]) => file);

        const now = Date.now();

        const known = [...results].filter(
          ([, o]) => o.status !== "unknown" && o.status !== "unfinished",
        );

        // A worker from before the upgrade to this Calder says no version: no lookup takes its result.
        const recordedAs = (file: string) => {
          const k = keys.get(file)!;

          return callsNix.has(k) ? nixKey(k, ranWith.get(file) ?? "unknown") : k;
        };

        yield* db(
          Rows.inChunks(known, (chunk) =>
            sql.withTransaction(
              Effect.forEach(
                chunk,
                ([file, o]) =>
                  sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at, job,
              provenance)
            values (${recordedAs(file)}, ${run.project}, ${row.name}, ${file}, ${run.id}, ${run.trust},
              ${o.status}, ${o.ms}, ${now}, ${jobOf.get(file) ?? null}, ${poolOf(run)})`,
                { discard: true },
              ),
            ),
          ),
        );
        yield* claimed.release();

        if (interrupted || (retry !== undefined && stopped(retry.r)))
          return yield* settle(run, row, { status: "cancelled" });

        const done = retry === undefined ? first : [...first, retry];

        const usage: Usage = {
          cpuSeconds: done.reduce((sum, d) => sum + (d.r.usage.cpuSeconds ?? 0), 0),
          memoryPeakBytes: Math.max(0, ...done.map((d) => d.r.usage.memoryPeakBytes ?? 0)),
        };

        const unfinished = [...results].filter(([, o]) => o.status === "unfinished").length;

        const extra = {
          attempts: context.collect.attempts,
          tests: context.collect.tests,
          files: { total: each.length, ran: misses.length - unfinished, flaky: flaky.length },
        };

        const bad = [...results]
          .filter(([, o]) => !["passed", "flaky"].includes(o.status))
          .map(([file]) => file);

        if (bad.length > 0) {
          const failed = (failedAgain ? done.toReversed() : done).find(
            (d) => d.r.result._tag !== "Passed" && d.files.some((f) => bad.includes(f)),
          );

          const result: JobResult = failed?.r.result ?? {
            _tag: "Died",
            message: `no result for ${bad.join(", ")}`,
          };

          return yield* settle(run, row, { ...fromResult(result, usage, extra), key });
        }

        if (flaky.length > 0)
          yield* Effect.logInfo(`${run.id} ${row.name}: ${flaky.join(", ")} passed on retry`);

        return yield* settle(run, row, { status: "passed", value: null, key, usage, ...extra });
      });

    /**
     * Whether a superseded run's running build of `drv` should stop. Not while a run that goes on builds the
     * same derivation, which waits for it (`builds`): stopping would make that run build it from the start.
     * Otherwise it stops when another build waits for its slots (`waiting`), or when no run of the project may
     * still want it, that is none still plans or has builds left to evaluate. A run that replaces it is created
     * and supersedes it before it plans, so while nobody waits for the slot, the build runs on until that run
     * knows what it builds.
     */
    const stopsBuild = (project: string, drv: string, waiting: () => number) =>
      Effect.map(
        db(Rows.liveBuilds(project)),
        (live) => !live.drvs.includes(drv) && (waiting() > 0 || !live.unknown),
      );

    /**
     * A build's expected time for its slot's queue (`sized`): how many derivations it would build, which
     * the step keeps, against the median of what its last ten builds counted. The dry run asks the binary
     * caches, so it gets 30 s before the step's usual time counts instead.
     */
    const buildExpected = (run: Rows.RunRow, name: string, drv: string, estimate: number) =>
      Effect.gen(function* () {
        if (!storeDrv.test(drv)) return estimate;

        const dry = yield* Exec.exec(["nix-store", "--realise", "--dry-run", ...only([drv])]).pipe(
          Effect.provideService(Exec.SpawnerTag, spawner),
          Effect.timeout("30 seconds"),
          Effect.orElseSucceed(() => null),
        );

        const count = dry === null || dry.exitCode !== 0 ? null : toBuild(dry.stderr);

        if (count === null) return estimate;

        const before = yield* db(sql<{
          to_build: number;
        }>`select steps.to_build from steps join runs on runs.id = steps.run_id
        where runs.project = ${run.project} and steps.name = ${name} and steps.to_build > 0 and steps.run_id != ${run.id}
        order by runs.created_at desc limit 10`);

        yield* db(
          sql`update steps set to_build = ${count} where run_id = ${run.id} and name = ${name}`,
        );
        const counts = before.map((r) => r.to_build).toSorted((a, b) => a - b);

        return sized(estimate, count, counts[Math.floor(counts.length / 2)]);
      });

    const rootDerivations = (run: Rows.RunRow, drvs: ReadonlyArray<string>) =>
      Roots.rootDerivations(join(Outputs.derivationRoots(config.stateDir), run.id), drvs).pipe(
        Effect.provideService(Exec.SpawnerTag, spawner),
        Effect.provideService(Roots.Registered, registered),
        Effect.catch((e) =>
          Effect.logWarning(`could not keep ${run.id}'s derivations from the garbage collector`, e),
        ),
      );

    /** Roots `drvs` in `dir`, which `finish` drops with the run's, and returns those Nix holds a root of there now. */
    const rooted = (dir: string, drvs: ReadonlyArray<string>) =>
      Roots.rootDerivations(dir, drvs).pipe(
        Effect.provideService(Exec.SpawnerTag, spawner),
        Effect.catch((e) =>
          Effect.logWarning(`could not keep derivations in ${dir} from the garbage collector`, e),
        ),
        Effect.andThen(Roots.held(dir)),
        Effect.provideService(Roots.Registered, registered),
        Effect.orElseSucceed(() => new Set<string>()),
      );

    /**
     * Where a build goes, of its derivation's `system`: to an agent of the system that builds (Agents `build`),
     * which publishes what it builds to the binary cache, or null for this host's slots. This host builds its own
     * system itself, so such a build goes to an agent only while one has a free build slot (`offload`). Another
     * system's builds Nix sends from here to builders that are the agents' hosts, holding this host's slots and
     * copying their closures through its store, so they wait for an agent while one that builds is around. A build
     * with a `reserve` stays here, since Nix picks the builder its reserve names, and so does every build while
     * this controller can't publish the derivations the agents fetch.
     */
    const builder = (
      run: Rows.RunRow,
      system: string | null,
      reserve: unknown,
    ): "wait" | "offload" | null => {
      if (reserve !== undefined || config.cache.publish === null) return null;
      const of = system ?? config.system;
      const pool = poolOf(run);

      const builders = agents
        .usage()
        .filter(
          (a) =>
            (a.connected || a.graced) &&
            a.current &&
            !a.evaluator &&
            a.builds > 0 &&
            a.platform === of &&
            a.pools.includes(pool),
        );

      if (builders.length === 0) return null;

      if (of !== config.system) return "wait";

      return builders.some((a) => a.freeBuilds > 0) ? "offload" : null;
    };

    /** Whether the binary cache serves an agent's build output, at one of the `CacheLooks`. */
    const cached = (out: string) =>
      Effect.gen(function* () {
        for (const wait of cacheLooks) {
          yield* Effect.sleep(wait);

          if (yield* cache.has(out)) return true;
        }

        return false;
      });

    /**
     * Puts a host's system in the binary cache, where the host's agent realises it, as a host deploy's worker
     * asks (WorkerServer `cachePublish`), or says why it couldn't. The controller's own host has it.
     */
    const publishSystem = (run: Rows.RunRow, host: string, path: string) =>
      Effect.gen(function* () {
        if (host === config.host || (yield* cache.has(path))) return undefined;

        if (!existsSync(path))
          yield* Outputs.realiseBuilt(config.stateDir, run.id, path).pipe(
            Effect.provideService(Exec.SpawnerTag, spawner),
            Effect.timeout(fetchWithin),
          );
        yield* cache.publish(path, { urgent: true });

        return (yield* cache.has(path))
          ? undefined
          : `${path} is not in the binary cache after publishing`;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(
            `publishing ${path} to the binary cache failed: ${Cause.pretty(cause).split("\n")[0]}`,
          ),
        ),
      );

    /** Whether a build output exists here or in the binary cache, which means its derivation built before. */
    const available = (out: string) =>
      Effect.gen(function* () {
        // nix-store asked about no path at all says yes.
        if (hashOf(out) === undefined) return false;

        const local = yield* Exec.exec(["nix-store", "--check-validity", ...only([out])]).pipe(
          Effect.provideService(Exec.SpawnerTag, spawner),
        );

        return local.exitCode === 0 || (yield* cache.has(out));
      }).pipe(
        Effect.timeout("20 seconds"),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Publishes a build output for the other hosts, in the background. Sharing is a convenience: a cache that can't
     * take the output slows no run down and fails none, but the step says so. Promotes to other hosts publish their
     * release themselves.
     */
    const share = (run: Rows.RunRow, step: string, out: string) =>
      Effect.gen(function* () {
        if (yield* cache.has(out)) return;
        yield* cache.publish(out);
      }).pipe(
        Effect.catch((e) =>
          Effect.gen(function* () {
            yield* Effect.logWarning(
              `${run.project} #${run.number} ${step}: publishing ${out} to the binary cache failed`,
              e,
            );
            yield* db(
              sql`update steps set publish_error = ${publishFailure(e)} where run_id = ${run.id} and name = ${step}`,
            );
            yield* publishStep(run.id, step);
          }),
        ),
        Effect.forkDetach,
        Effect.asVoid,
      );

    /**
     * The secrets `names` a step gets when its run grants it secrets (`granted`), as their files hold them: a
     * key's format can need its final newline. A step that names one of the project's default-branch secrets in
     * a run that isn't the default branch's gets nothing and dies instead, before it runs or takes a result.
     */
    /**
     * The hosts a same-repo pull request's task reaches on private addresses (Task `reach`), each of which
     * the project's `reach` must cover: an exact name its own or one of its `*.` patterns', a pattern one
     * of its patterns or under one. Only a same-repo pull request's run grants them: trusted runs' network
     * reaches the hosts anyway, and other untrusted runs' tasks reach none.
     */
    const reachOf = (
      run: Rows.RunRow,
      step: string,
      wanted: ReadonlyArray<string>,
    ): { readonly reach: ReadonlyArray<string> } | { readonly refused: Settled } => {
      const event = JSON.parse(run.event) as Domain.Event;

      // As the plan grants it (Plan.ts `reaches`), checked here too, since a planning worker runs the
      // pull request's code and reports its plan itself.
      const ofBranch =
        run.trust === "pr" &&
        run.fork === 0 &&
        event._tag === "PullRequest" &&
        event.fork === false;

      if (wanted.length === 0 || !ofBranch) return { reach: [] };
      const granted = projects.get(run.project)?.reach ?? [];

      const covered = (host: string) =>
        granted.some(
          (g) =>
            host === g ||
            (g.startsWith("*.") && host.slice(host.startsWith("*.") ? 1 : 0).endsWith(g.slice(1))),
        );

      const not = wanted.filter((host) => !covered(host));

      if (not.length === 0) return { reach: wanted };
      const message = `${step} reaches ${not.join(", ")}, which the project's reach (${granted.join(", ") || "none"}) doesn't cover`;

      return { refused: { status: "died", error: { tag: "Died", message, json: null } } };
    };

    const grant = (
      run: Rows.RunRow,
      step: string,
      names: ReadonlyArray<string>,
      granted: boolean,
    ): { readonly secrets: Record<string, string> } | { readonly refused: Settled } => {
      const project = projects.get(run.project);
      const event = JSON.parse(run.event) as Domain.Event;

      const own = (map: { readonly [name: string]: string } | undefined, name: string) =>
        map !== undefined && Object.hasOwn(map, name) ? map[name] : undefined;

      /** Calder's own placement token, which a project that configures the secret itself doesn't get. */
      const derived = (name: string) =>
        name === "placement-token" &&
        config.placementKey !== null &&
        own(project?.secrets, name) === undefined;

      const only = names.filter(
        (name) => own(project?.defaultBranchSecrets, name) !== undefined || derived(name),
      );

      if (
        project !== undefined &&
        only.length > 0 &&
        !Rows.ofDefaultBranch(event, project.defaultBranch)
      ) {
        const list = only.map((name) => `"${name}"`).join(", ");

        const message =
          `${step} needs the secret${only.length === 1 ? "" : "s"} ${list}, which only runs of ${project.defaultBranch} ` +
          `get (its pushes, schedules and manual runs), not this ${Event.describe(event)}`;

        return { refused: { status: "died", error: { tag: "Died", message, json: null } } };
      }

      if (!granted) return { secrets: {} };

      return {
        secrets: Object.fromEntries(
          names.flatMap((name) => {
            const file = own(project?.defaultBranchSecrets, name) ?? own(project?.secrets, name);

            if (file !== undefined) return [[name, readFileSync(file, "utf8")]];

            if (project !== undefined && name === "placement-token" && config.placementKey !== null)
              return [[name, placementToken(config.placementKey, run.project)]];

            return [];
          }),
        ),
      };
    };

    // ---------------------------------------------------------------------------------- settleAdopted

    /**
     * Ends what a step that won't run, such as a cancelled run's, has of the workers a restart left running. Those whose result is
     * journaled (an action, a host deploy, a task that holds a lease) are waited for, as a cancel waits for an
     * action, and an unsharded one's result settles the step. A sharded step's result needs all its shards,
     * so the run's end cancels it, as it does one whose worker never started its job or was lost; each
     * shard's outcome and result are kept, as when its run was superseded while it ran. The other workers
     * stop at once.
     */
    const finishAdopted = (run: Rows.RunRow, name: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const step = yield* db(Rows.loadStep(run.id, name));
        const deploy = step === undefined ? null : (Rows.spec(step).deploy ?? null);
        const noUsage = { cpuSeconds: null, memoryPeakBytes: null };

        // A trial that started finishes too, which the host's reconciler follows (Hosts `settled`).
        if (step !== undefined && deploy?.trial === true) {
          if (Rows.terminal(step.status)) return;
          const result = yield* hosts.settled(run.id, name);

          if (result !== undefined)
            yield* settle(run, step, fromResult(result, noUsage, { attempts: 1 }));

          return;
        }

        const promoted =
          step !== undefined && deploy !== null && deploy.promote !== true
            ? yield* db(Hosts.promotionOf(run.id, name))
            : undefined;

        if (step !== undefined && promoted !== undefined) {
          if (Rows.terminal(step.status)) return;

          const result = yield* hosts.applied({
            ...promoted,
            onStart: Effect.void,
            onWaiting: () => Effect.void,
            stop: Effect.void,
          });

          if (result !== null)
            yield* settle(run, step, fromResult(result, noUsage, { attempts: 1 }));

          return;
        }

        const mine = jobs.adopted().flatMap((a) =>
          a.spec._tag === "Step" && a.spec.run.id === run.id && a.spec.step === name
            ? [
                {
                  id: a.id,
                  keeps: a.keepsResult,
                  shard: a.spec.shard ?? null,
                  startedAt: a.startedAt,
                },
              ]
            : [],
        );

        if (mine.length === 0) return;
        const row = yield* db(Rows.loadStep(run.id, name));

        const kept =
          row === undefined || Rows.terminal(row.status) ? [] : mine.filter((w) => w.keeps);

        yield* Effect.forEach(
          mine.filter((w) => !kept.includes(w)),
          (w) => jobs.abandon(w.id),
          { discard: true },
        );

        if (row === undefined || kept.length === 0) return;
        const spec = Rows.spec(row);
        const task = spec.task;

        // A task with `each` keeps what its files did instead (`eachTask`).
        const byName =
          task !== null && task.each === null && kept.some((w) => w.shard !== null)
            ? new Map((yield* db(Rows.loadSteps(run.id))).map((s) => [s.name, s]))
            : undefined;

        const collect = {
          tests: [] as Array<HeardTest>,
          attempts: 0,
        };

        yield* Effect.acquireUseRelease(
          // What the worker held of its task's key, let go once the step's result is in.
          Effect.sync(() => {
            const claim = adoptedClaims.get(`${run.id}\0${name}`);
            adoptedClaims.delete(`${run.id}\0${name}`);

            return claim;
          }),
          () =>
            Effect.gen(function* () {
              const done = yield* Effect.forEach(
                kept,
                (w) =>
                  Effect.gen(function* () {
                    const d = yield* jobs.reattach(
                      w.id,
                      heard(run, row, w.shard?.index ?? null, collect),
                      spec.timeout,
                      true,
                    );

                    if (w.shard !== null && byName !== undefined && d.result._tag !== "Lost")
                      yield* recordShard(
                        run,
                        name,
                        w.shard.index,
                        taskKey(task!.keyBase, interpolated(task!, byName), w.shard),
                        { ...d, startedAt: w.startedAt },
                      );

                    return { ...d, shard: w.shard };
                  }),
                { concurrency: "unbounded" },
              );

              const r = done.find((d) => d.shard === null && d.result._tag !== "Lost");

              if (r === undefined) return;

              // A task's result is kept under the step's key, as its own `step` would keep it.
              yield* settle(run, row, {
                ...fromResult(r.result, r.usage, {
                  attempts: collect.attempts,
                  tests: collect.tests,
                }),
                ...(spec.task !== null && row.key !== null ? { key: row.key } : {}),
              });
            }),
          (claim) => claim?.release() ?? Effect.void,
        );
      });

    const settleAdopted = (runId: string, options: { readonly stop?: boolean } = {}) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));

        const adopted = jobs
          .adopted()
          .filter((a) => a.spec._tag !== "Apply" && a.spec.run.id === runId);

        const stops = run === undefined || options.stop === true;

        yield* Effect.forEach(
          stops ? adopted : adopted.filter((a) => a.spec._tag !== "Step"),
          (a) => jobs.abandon(a.id),
          { discard: true },
        );

        if (stops) return;

        yield* Effect.forEach(
          new Set(adopted.flatMap((a) => (a.spec._tag === "Step" ? [a.spec.step] : []))),
          (name) => finishAdopted(run, name),
          { concurrency: "unbounded", discard: true },
        );

        const switching = (yield* db(Rows.loadSteps(runId))).filter(
          (r) =>
            !Rows.terminal(r.status) &&
            (Rows.spec(r).deploy ?? null) !== null &&
            Rows.spec(r).deploy?.promote !== true,
        );

        yield* Effect.forEach(switching, (row) => finishAdopted(run, row.name), {
          concurrency: "unbounded",
          discard: true,
        });
      });

    // ----------------------------------------------------------------------------------------- finish

    const finish = (runId: string) =>
      Effect.gen(function* () {
        // Its builds go on as their derivations come (`reported`), so its evaluation may still keep footprint
        // records and root derivations: the run ends after it, also one a restart left running (`resumed`).
        const ofRun = yield* db(Rows.loadRun(runId));

        if (ofRun !== undefined) yield* resumed(ofRun);
        const evaluating = evaluations.get(runId);

        if (evaluating !== undefined) yield* Deferred.await(evaluating.ended);

        // Read, decided and written in one transaction, so a cancel that comes meanwhile isn't overwritten.
        const decided = yield* db(
          sql.withTransaction(
            Effect.gen(function* () {
              const run = yield* Rows.loadRun(runId);

              if (run === undefined) return undefined;
              const steps = yield* Rows.loadSteps(runId);

              const failed = steps.some(
                (s) => s.status === "failed" || s.status === "died" || s.status === "blocked",
              );

              const cancelled =
                run.status === "cancelled" || steps.some((s) => s.status === "cancelled");

              const final: Domain.RunStatus =
                run.status === "errored"
                  ? "errored"
                  : failed
                    ? "failed"
                    : cancelled
                      ? "cancelled"
                      : "passed";

              const now = Date.now();
              yield* sql`update runs set status = ${final}, finished_at = coalesce(finished_at, ${now}) where id = ${runId}`;
              // A rerun's tasks ask for their setups anew: one that reuses its result wants none.
              yield* sql`update steps set wanted = 0 where run_id = ${runId} and wanted = 1`;

              // A run cancelled across a restart or while planning can leave steps that never settled.
              const left = yield* sql<{
                name: string;
                kind: string;
              }>`update steps set status = 'cancelled', finished_at = ${now}
              where run_id = ${runId} and status in ('pending', 'queued', 'running') returning name, kind`;

              // What Gitea hears is queued with what it reports (Statuses.ts).
              for (const s of left)
                if (s.kind !== "output")
                  yield* status(run, `calder/${s.name}`, "error", "cancelled");

              const failing = steps
                .filter((s) => s.status === "failed" || s.status === "died")
                .map((s) => s.name);

              yield* status(
                run,
                "calder",
                final === "passed" ? "success" : final === "failed" ? "failure" : "error",
                final === "passed"
                  ? `passed in ${duration(now - (run.started_at ?? run.created_at))}`
                  : failing.length > 0
                    ? `failed: ${failing.join(", ")}`
                    : final,
              );

              return { run, final, now, left };
            }),
          ),
        );

        if (decided === undefined) return;
        const { run, final, now, left } = decided;

        yield* Effect.forEach(
          left,
          (s) =>
            Effect.sync(() => live.finish(runId, s.name)).pipe(
              Effect.andThen(publishStep(runId, s.name)),
            ),
          { concurrency: 4, discard: true },
        );
        yield* telemetry.exportSpan({
          traceId: run.trace_id,
          spanId: run.span_id,
          parentId: null,
          name: `${run.project} #${run.number}`,
          start: run.created_at,
          end: now,
          error: final !== "passed",
          attributes: {
            "calder.project": run.project,
            "calder.run": run.id,
            "calder.status": final,
            "vcs.revision": run.sha,
          },
        });
        cancels.delete(runId);
        supersedes.delete(runId);
        evaluations.delete(runId);
        // What none of its steps committed, such as a job of a step a cancel ended.
        yield* db(Rows.forgetJobs(runId));
        yield* changed(runId);
        // A report that started before the run ended may still root what it took.
        yield* Effect.forEach([...(reporting.get(runId) ?? [])], Deferred.await, { discard: true });
        yield* Outputs.unrootDerivations(config.stateDir, runId).pipe(
          Effect.catch((e) => Effect.logWarning(`could not drop ${runId}'s derivation roots`, e)),
        );
        yield* publishRun(runId);
        yield* comments.touch(runId);
      }).pipe(Effect.catchCause((cause) => Effect.logError("finish failed", cause)));

    // The row and the signal that stops the run's work change together, also when the caller goes away.
    const cancel = (runId: string, reason: string) =>
      Effect.gen(function* () {
        const rows = yield* Effect.uninterruptible(
          db(sql<{
            id: string;
          }>`update runs set status = 'cancelled', error = ${reason}
        where id = ${runId} and ${sql.in("status", activeStatuses)} returning id`).pipe(
            Effect.tap((rows) =>
              rows.length === 0 ? Effect.void : Deferred.succeed(cancelSignal(runId), reason),
            ),
          ),
        );

        if (rows.length === 0) return;
        yield* publishRun(runId);
      });

    const supersede = (runId: string, reason: string) =>
      Effect.gen(function* () {
        const rows = yield* Effect.uninterruptible(
          db(sql<{
            id: string;
          }>`update runs set status = 'cancelled', error = ${reason}
        where id = ${runId} and ${sql.in("status", activeStatuses)} returning id`).pipe(
            Effect.tap((rows) =>
              rows.length === 0
                ? Effect.void
                : Effect.suspend(() => {
                    // Before the signal: the run's queued claims leave the queues at once, so no slot goes
                    // to them and none counts as a claim waiting for a superseded build's slot (`stopsBuild`).
                    for (const pool of pools()) pool.withdraw(runId);

                    return Deferred.succeed(supersedeSignal(runId), reason);
                  }),
            ),
          ),
        );

        if (rows.length === 0) return;
        yield* publishRun(runId);
      });

    const retry = (
      runId: string,
      reason: string,
      options: {
        readonly only?: ReadonlyArray<string>;
        readonly quiet?: boolean;
        readonly settled?: (names: ReadonlyArray<string>) => Effect.Effect<void>;
      } = {},
    ) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));

        if (run === undefined || run.status === "cancelled" || !(yield* db(Rows.hasPlan(runId))))
          return [];
        const ended = (yield* db(Rows.loadSteps(runId))).filter((r) => Rows.terminal(r.status));

        const again =
          options.only ??
          retryable(ended.map((r) => ({ name: r.name, status: r.status, spec: Rows.spec(r) })));

        // What a step that runs again reads has to hold up: a build's output and a task's. It stays rooted for the
        // reopened run while this store holds it. Otherwise the build runs again, which takes what the binary cache
        // still has as a new run does, or builds, and so does the task, after what it reads itself. studienbuch-987's
        // bundle had left both by its reruns, and each rerun's preview failed (F48). Nothing here asks the network:
        // Delivery's round waits for every project's rerun.
        const kept = new Map(
          ended.flatMap((r) =>
            Rows.succeeded(r.status) && !again.includes(r.name) ? [[r.name, r] as const] : [],
          ),
        );

        const specs = new Map(ended.map((r) => [r.name, Rows.spec(r)]));
        const gone = new Map<string, string>();
        const readers = [...again];

        for (const reader of readers) {
          const spec = specs.get(reader);

          if (spec === undefined) continue;

          // As `step` reads them: an action reads the outcomes of its exits, a task's (`afterEnded`) only order it.
          for (const name of [...spec.needs, ...(spec.action === null ? [] : spec.exits)]) {
            const row = kept.get(name);

            if (row === undefined) continue;
            kept.delete(name);

            const out =
              row.kind === "build" || row.kind === "output"
                ? JSON.parse(row.value ?? "null")
                : null;

            if (typeof out !== "string" || hashOf(out) === undefined) continue;

            // Rooting fails, without substituting, for a path the nightly collection deleted after it looked.
            const rooted = yield* Outputs.rootBuilt(config.stateDir, runId, out).pipe(
              Effect.provideService(Exec.SpawnerTag, spawner),
              Effect.catch((e) =>
                Effect.logWarning(`could not keep ${out} from the garbage collector`, e).pipe(
                  Effect.as(false),
                ),
              ),
            );

            if (rooted) continue;
            gone.set(name, `${out} left this store`);
            const task = specs.get(name)?.output?.task;

            if (task === undefined || again.includes(task) || gone.has(task)) continue;
            readers.push(task);

            // With its other outputs, or the steps would read those of two different runs of it.
            for (const [name, { output }] of specs) {
              if (name !== task && output?.task !== task) continue;
              kept.delete(name);

              if (!again.includes(name)) gone.set(name, `${out} left this store`);
            }
          }
        }

        const names = [...again, ...gone.keys()];
        // An attempt whose row ended still reports it, such as its tests; that would land after the reset.
        yield* options.settled?.(names) ?? Effect.void;

        const reopen = db(
          sql.withTransaction(
            Effect.gen(function* () {
              const rows = (yield* Rows.loadSteps(runId)).filter(
                (r) => names.includes(r.name) && Rows.terminal(r.status),
              );

              if (rows.length === 0) return [];

              const reopened =
                yield* sql`update runs set status = 'running', finished_at = null, error = null,
            retries = retries + ${options.quiet === true ? 0 : 1}
          where id = ${runId} and status != 'cancelled' returning id`;

              if (reopened.length === 0) return [];
              yield* Rows.thicken(runId);
              const picked = rows.map((r) => r.name);
              // A build counts its infrastructure attempts on from `attempts` (`step`), so one that runs again gets them all again.
              yield* sql`update steps set status = 'pending', started_at = null, finished_at = null, queued_at = null, waiting = null,
            value = null, outputs = null, reused_from = null, error_tag = null, error_message = null, error_json = null, excerpt = null,
            publish_error = null, contradicts = null, tests_passed = null, tests_failed = null, tests_skipped = null, tests_flaky = null,
            files_total = null, files_ran = null, files_flaky = null,
            attempts = 0
          where run_id = ${runId} and ${sql.in("name", picked)}`;
              yield* sql`delete from tests where run_id = ${runId} and ${sql.in("step", picked)}`;
              yield* Hosts.retire(runId, picked);
              yield* sql`delete from shards where run_id = ${runId} and ${sql.in("step", picked)} and status != 'passed'`;

              if (options.quiet !== true) {
                for (const r of rows)
                  if (r.kind !== "output")
                    yield* status(run, `calder/${r.name}`, "pending", "runs again");

                const { failing, left } = failingSoFar(yield* Rows.loadSteps(runId));

                yield* failing.length > 0
                  ? status(
                      run,
                      "calder",
                      "failure",
                      `failed: ${failing.join(", ")}; ${left} steps left`,
                    )
                  : status(run, "calder", "pending", `running again: ${picked.join(", ")}`);
              }

              return rows;
            }),
          ),
        );

        // The output sweep lets go by when a run ended, which it reads long before it removes the roots.
        const reset = yield* Outputs.rooting.withPermits(1)(reopen);

        if (reset.length === 0) return [];

        // What the run keeps is its own again, though the sweep may have let go of it since the run ended.
        for (const r of ended)
          if (Rows.succeeded(r.status) && !names.includes(r.name))
            for (const path of Object.values(
              JSON.parse(r.outputs ?? "{}") as Record<string, string>,
            ))
              if (existsSync(path))
                yield* Outputs.root(config.stateDir, path, [
                  "--option",
                  "substitute",
                  "false",
                ]).pipe(
                  Effect.provideService(Exec.SpawnerTag, spawner),
                  Effect.catch((e) =>
                    Effect.logWarning(`could not keep ${path} from the garbage collector`, e),
                  ),
                );

        // A batch evaluation that ended gave what it could; a build that still lacks its derivation evaluates again.
        const evaluated = evaluations.get(runId);

        if (evaluated !== undefined && Deferred.isDoneUnsafe(evaluated.ended))
          evaluations.delete(runId);

        for (const r of reset) {
          yield* publishStep(runId, r.name);

          if (options.quiet === true) continue;
          yield* logTo(
            run,
            r.name,
            r.span_id,
            null,
          )({
            _tag: "Log",
            stream: "calder",
            text: `runs again: ${gone.get(r.name) ?? reason}`,
            timestamp: Date.now(),
          });
        }

        yield* publishRun(runId);

        return reset.map((r) => r.name);
      });

    const unblocked = (runId: string) =>
      Effect.gen(function* () {
        const rows = yield* db(Rows.loadSteps(runId));
        const status = new Map(rows.map((r) => [r.name, r.status]));

        // What blocks a step, as `step` decides it: a dependency that ended without passing or being skipped.
        return rows
          .filter((r) => {
            const spec = Rows.spec(r);

            return (
              r.status === "blocked" &&
              ![...spec.needs, ...spec.after].some((d) =>
                ["failed", "died", "blocked", "cancelled"].includes(status.get(d) ?? "blocked"),
              )
            );
          })
          .map((r) => r.name);
      });

    const built = (runId: string, name: string) =>
      Effect.gen(function* () {
        const row = yield* db(Rows.loadStep(runId, name));
        const build = row === undefined ? null : Rows.spec(row).build;

        return build !== null && build.out !== null && (yield* available(build.out));
      });

    // A run may wait longer for its last steps than the cache keeps what it built or reused: on 24 Dec a run reused
    // t3code's release, the cache deleted it 43 minutes later, and the promotion died of it.
    yield* Effect.sleep(yield* RenewEvery).pipe(
      Effect.andThen(
        db(sql<{
          value: string;
        }>`select distinct b.value from steps s,
            json_each(json_array(json_extract(s.spec, '$.needs'), json_extract(s.spec, '$.exits'))) l, json_each(l.value) n
          join steps b on b.run_id = s.run_id and b.name = n.value
          where s.run_id in (select id from runs where status = 'running')
            and s.status in ('pending', 'queued', 'running') and s.kind != 'build'
            and b.kind = 'build' and b.status in ('passed', 'reused') and b.value is not null`),
      ),
      Effect.flatMap((rows) =>
        cache.keep(
          rows.map((r) => String(JSON.parse(r.value))).filter((out) => hashOf(out) !== undefined),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("could not have the binary cache keep the runs' builds", cause),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    /** One audit at a time, the nightly ones' and `calder audit`'s. */
    const auditing = yield* Semaphore.make(1);

    /**
     * Checks the footprint records a plan of the default branch's head of `project` would take against a
     * fresh evaluation of their attributes there, and drops each record it contradicts: one whose attribute
     * evaluates to another derivation. Each mismatch is logged with what the fresh evaluation read that the
     * record didn't, and kept for the UI.
     *
     * Nothing waits for an audit, so it holds nothing a run waits for. A plan job that evaluates nothing
     * picks the records (Resolve.ts `heldRecords`), without a plan slot. An agent that evaluates then evaluates
     * them as background work, which any job that waits for that agent stops (Agents `background`), for at
     * most `evaluationCap`; where that gives no result, this host evaluates them, also without a slot. Its
     * jobs here are background jobs too, in a unit with little CPU, disk and memory (Jobs `background`). On 5 Dec
     * fleet's audit evaluated all of fleet's attributes on srv-2 in fleet's only plan slot for 90 minutes,
     * and 9 fleet runs waited for it.
     */
    const audit = (project: string) =>
      auditing
        .withPermits(1)(
          Effect.gen(function* () {
            const p = projects.get(project);

            if (p === undefined) return [];
            const branch = p.defaultBranch;
            const sha = yield* hosting.head(p.repo, branch);
            yield* mirror.fetch(project);
            const dir = yield* mirror.pipelineDir(project, sha);
            const short = `${project}@${sha.slice(0, 12)}`;

            // What its jobs say goes to this log, which tells where a slow audit spent its time.
            const told = (job: string) => (event: JobEvent) =>
              event._tag === "Log"
                ? Effect.logInfo(`the audit of ${short} (${job}): ${StepLog.plain(event.text)}`)
                : Effect.void;

            const info: RunInfo = {
              id: `${project}-audit`,
              project,
              number: 0,
              revision: sha,
              branch,
              trust: "trusted",
              event: { _tag: "Push", branch },
              flake: mirror.flake(project, sha),
              mirror: mirror.path(project),
              mirrors: mirror.byUrl(),
              pipelineDir: dir,
              system: config.system,
            };

            const records = yield* db(Rows.records({ project }, "default-branch"));

            if (records === undefined) {
              yield* Effect.logInfo(`audited ${short}: it has no records`);

              return [];
            }

            // Nothing waits for it, so it goes after every other job that waits for this host's memory.
            const auditClaim = (memory: number | null): Slots.Claim => ({
              project,
              expected: 0,
              run: 0,
              background: true,
              label: `${project}'s audit`,
              memory,
            });

            const picked = yield* slots.unslotted.with(
              auditClaim(null),
              jobs.run(
                {
                  _tag: "Plan",
                  run: info,
                  earlier: null,
                  records,
                  audit: true,
                },
                { pool: "default-branch", background: true, onEvent: told("picking records") },
              ),
            );

            if (picked.result._tag !== "Planned") {
              yield* Effect.logWarning(
                `the audit of ${project} could not plan: ${"message" in picked.result ? picked.result.message : picked.result._tag}`,
              );

              return [];
            }

            const picks = picked.result.plan.held;

            if (picks === undefined || picks.records.evaluations.length === 0) {
              yield* Effect.logInfo(`audited ${short}: no record holds there`);

              return [];
            }

            const held = picks.records;

            /** The job that checks `some` of the records; its attributes come from them, not `builds`. */
            const check = (some: Records): Extract<Job, { _tag: "Step" }> => ({
              _tag: "Step",
              run: info,
              step: "audit",
              shard: null,
              attempt: 1,
              workspace: null,
              inputs: {},
              secrets: {},
              derivation: null,
              deps: null,
              files: null,
              // An agent checks them only under the settings they were picked under.
              evaluate: {
                builds: [],
                planned: [],
                audit: some,
                controller: picks.settings,
              },
            });

            // An older worker says nothing about the records.
            const checked = (result: JobResult) =>
              result._tag === "Evaluated" && result.mismatches !== undefined
                ? { mismatches: result.mismatches, unchecked: result.unchecked ?? [] }
                : undefined;

            const started = Date.now();
            const until = started + Duration.toMillis(Duration.fromInputUnsafe(evaluationCap));
            const remote = yield* forEvaluator(check(held), project);
            let there: ReturnType<typeof checked>;
            let agent: string | undefined;
            /** Why the agent gave no result, once it was asked. */
            let gave: string | undefined;

            // On an agent while one that evaluates is around, and there again after a run's evaluation stopped
            // it, for at most `evaluationCap` in all: srv-2 took 90 minutes for fleet's where dev-hauke
            // takes 5.
            while (there === undefined && (yield* agents.evaluating("default-branch"))) {
              let placed: string | undefined;

              const done = yield* jobs
                .run(remote, {
                  pool: "default-branch",
                  evaluation: true,
                  background: true,
                  memory: yield* evaluationMemory(project),
                  timeout: Duration.toMillis(evaluationTimeout),
                  onEvent: told("evaluating on an agent"),
                  onAgent: (name) => Effect.sync(() => (placed = name)),
                })
                .pipe(
                  Effect.timeoutOption(Math.max(0, until - Date.now())),
                  Effect.map(Option.getOrUndefined),
                );

              if (done === undefined) {
                gave = `none within ${evaluationCap}`;
                break;
              }

              there = checked(done.result);

              if (there !== undefined) agent = placed;
              else {
                gave = why(done.result);

                // Only an agent that took it and lost it, as when a run's evaluation stopped it, takes it again.
                if (placed === undefined || done.result._tag !== "Lost") break;
              }
            }

            // Here: what the agent didn't check, such as an attribute too large for its memory, or everything.
            const left =
              there === undefined
                ? held
                : {
                    footprints: held.footprints,
                    evaluations: held.evaluations.filter((e) => there.unchecked.includes(e.attr)),
                  };

            let mismatches = there?.mismatches ?? [];
            let unchecked = there?.unchecked ?? [];
            const where = agent === undefined ? [] : [`on ${agent}`];

            if (left.evaluations.length > 0) {
              yield* Effect.logInfo(
                there === undefined
                  ? `the audit of ${short} evaluates here${gave === undefined ? "" : `: no agent gave a result (${gave})`}`
                  : `the audit of ${short} evaluates here the ${left.evaluations.length} records ${agent} couldn't check`,
              );

              const here = yield* slots.unslotted.with(
                auditClaim(yield* estimates.evaluations(project)),
                jobs.run(check(left), {
                  pool: "default-branch",
                  background: true,
                  onEvent: told("evaluating here"),
                }),
              );

              const result = checked(here.result);

              if (result === undefined && there === undefined) {
                yield* Effect.logWarning(
                  `the audit of ${short} could not evaluate: ${why(here.result)}`,
                );

                return [];
              }

              where.push("here");
              mismatches = [...mismatches, ...(result?.mismatches ?? [])];
              unchecked = result?.unchecked ?? left.evaluations.map((e) => e.attr);
            }

            for (const m of mismatches) {
              const record = held.evaluations.find((e) => e.id === m.record);

              const used = yield* db(
                sql.withTransaction(
                  Effect.gen(function* () {
                    // The runs whose plans took this record, such as deploys that may have shipped the wrong derivation.
                    const runs =
                      m.record === undefined
                        ? []
                        : yield* sql<{ run_id: string }>`select run_id from run_records
                        where evaluation = ${m.record} order by run_id`;

                    // Until its footprint changes, the attribute isn't recorded again: it would be wrong again.
                    // The digest is the audited record's, which a run may have pruned meanwhile.
                    if (record !== undefined)
                      yield* sql`insert into record_blocks (project, attr, digest)
                      values (${project}, ${m.attr}, ${record.digest}) on conflict do nothing`;

                    yield* sql`delete from evaluations where project = ${project} and attr = ${m.attr}`;
                    yield* sql`insert into audit_mismatches (project, attr, revision, detail, at)
                    values (${project}, ${m.attr}, ${sha}, ${JSON.stringify({ ...m, runs: runs.map((u) => u.run_id) })}, ${Date.now()})`;

                    return runs;
                  }),
                ),
              );

              // infra's CalderFootprintRecordWrong alert matches this line (modules/features/calder/alerts.nix).
              yield* Effect.logError(
                `footprint record wrong: ${project} ${m.attr} at ${sha.slice(0, 12)} evaluated to ${m.evaluated?.drv ?? "nothing"} where its ` +
                  `record said ${m.recorded?.drv ?? "nothing"}; runs that took it: ${used.map((u) => u.run_id).join(", ") || "none"}; ` +
                  `the fresh evaluation also read ${m.missed.join(", ") || "nothing the record didn't"}`,
              );
            }

            const summary = `audited ${short}: ${mismatches.length} records contradicted, of ${held.evaluations.length} that hold there, evaluated ${where.join(" and ")} in ${Math.round((Date.now() - started) / 1000)} s`;

            yield* unchecked.length === 0
              ? Effect.logInfo(summary)
              : Effect.logWarning(
                  `${summary}; Nix gave no answer for ${unchecked.length}, whose records stay unchecked: ${unchecked.slice(0, 5).join(", ")}`,
                );

            return mismatches;
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`the audit of ${project} failed`, cause).pipe(Effect.as([])),
          ),
        );

    // Every night, each project's default branch head is audited, one project at a time.
    const nextNight = () => {
      const at = new Date();
      at.setHours(3, 30, 0, 0);

      if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);

      return at.getTime() - Date.now();
    };

    yield* Effect.suspend(() => Effect.sleep(nextNight())).pipe(
      Effect.andThen(Effect.forEach(projects.all(), (p) => audit(p.name), { discard: true })),
      Effect.forever,
      Effect.forkScoped,
    );

    const findHeads = Effect.gen(function* () {
      const queues = yield* db(
        sql<{
          project: string;
        }>`select distinct project from merges where status in ('waiting', 'updating')`,
      );

      const waiting = new Set(queues.map((q) => q.project));

      for (const project of heads.keys()) if (!waiting.has(project)) heads.delete(project);

      for (const project of waiting) heads.set(project, yield* db(Rows.mergeHead(project)));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("looking up what the merge queues wait for failed", cause),
      ),
    );

    yield* findHeads.pipe(
      Effect.andThen(Effect.sleep(spillEvery)),
      Effect.forever,
      Effect.forkScoped,
    );

    // Agents' free slots go to the tasks waiting here that may run there, the one the queue puts first each:
    // a task finds its place once, and without this one that found every agent busy waited for this host
    // while agents freed up beside it. A sleeping agent's host is woken for them, unless the agent said it
    // doesn't run their pool's jobs.
    yield* Effect.gen(function* () {
      // The jobs given to agents here count toward their project's load at once, before their agent takes them.
      const given = new Map<string, number>();

      for (const agent of helpers()) {
        let room = agent.room;
        // An agent that admits by its host's memory takes its first job whatever its size, once.
        let first = agent.first;

        for (let free = agent.free; free > 0; free--) {
          // A task goes to a smaller agent than it needs only while none of its kind holds all of it, as
          // when it starts (`place`). Otherwise `place` sent it back from the smaller agent each time, and it
          // queued here anew behind the tasks that came after it.
          const took = slots.tasks.spill(
            agent.platform,
            agent.portableOnly,
            agent.pools,
            (memory, spill) =>
              (first || (!agent.stale && (room === null || reservation(agent, memory) <= room))) &&
              (holdsWhole(agent, memory) || !heldWhole(memory, spill.pool, spill.to)),
            // On every platform the claim may go to.
            (claim) => {
              const platforms = claim.spill?.to ?? [agent.platform];

              return (
                agents.load(claim.project, ...platforms) +
                platforms.reduce((sum, p) => sum + (given.get(`${p} ${claim.project}`) ?? 0), 0)
              );
            },
          );

          if (took === null) break;
          const at = `${agent.platform} ${took.project}`;
          given.set(at, (given.get(at) ?? 0) + 1);

          if (room !== null) room -= reservation(agent, took.memory);
          first = false;
        }
      }

      if (Date.now() >= rouseFrom)
        for (const { to, pool, memory } of slots.tasks.spilling())
          yield* agents.rouse({
            platform: to[0]!,
            also: to.slice(1),
            pool,
            memory,
            evaluation: false,
            build: null,
            reach: [],
            secretless: false,
            host: null,
          });

      // Jobs that wait here for room on this host start once it came free (Slots `hostGate`), and those that
      // waited for agents that left start here (Slots `elsewhere`).
      hostMemory?.poke();
      slots.tasks.join();
      slots.tasks.poke();
    }).pipe(Effect.andThen(Effect.sleep(spillEvery)), Effect.forever, Effect.forkScoped);

    const local: RunsCore["Service"]["local"] = (claim, effect) =>
      slots.unslotted.with(claim, effect);

    return Context.make(RunsCore, {
      plan,
      findHeads,
      step,
      built,
      settleAdopted,
      finish,
      cancel,
      supersede,
      audit,
      retry,
      unblocked,
      changes,
      changed,
      local,
    } satisfies RunsCore["Service"]).pipe(Context.add(Reported, { reported }));
  }),
).pipe(Layer.provideMerge(Estimates.layer));
