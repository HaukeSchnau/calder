import { Calder } from "@calder-ci/core";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as Evaluators from "#/Evaluators.ts";
import * as Exec from "#/Exec.ts";
import { groupId } from "#/Groups.ts";
import { sha256 } from "#/Keys.ts";
import * as MemoryNeed from "#/MemoryNeed.ts";
import type { Job, JobEvent, JobResult, Pool } from "#/Protocol.ts";
import { appAttr, compatibility, sandboxed, Unauthorized } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Agents, type Placement } from "./Agents.ts";
import type * as Slots from "./Slots.ts";
import type { Gate } from "./Gate.ts";
import { Config } from "./Config.ts";

export type { Pool } from "#/Protocol.ts";

export interface Sample {
  readonly timestamp: number;
  readonly cpuPercent: number;
  readonly memoryBytes: number;
}

/**
 * What a job deploys while it holds a deploy lease: the lease, its app and its promotion endpoints, which
 * a task that deploys through its own tool has none of (null).
 */
export interface Lease {
  readonly project: string;
  readonly app: string;
  readonly targets: ReadonlyArray<string> | null;
  /** The targets' systems, whose releases a promotion may publish. */
  readonly systems?: ReadonlyArray<string>;
}

/** How many attributes an evaluation evaluates together: its builds', or the audit's records' but the app's. */
const attributes = (spec: Job) =>
  spec._tag !== "Step" || spec.evaluate === undefined
    ? 0
    : (spec.evaluate.audit?.evaluations.filter((e) => e.attr !== appAttr).length ??
      new Set(spec.evaluate.builds.map((b) => b.attr)).size);

export interface ActiveJob {
  readonly id: string;
  readonly tokenHash: string;
  /** An agent of another of the job's `systems` that takes it makes its run's system the agent's. */
  spec: Job;
  readonly pool: Pool;
  /** The systemd unit template of a local worker: its pool's, or its larger one (`large`). */
  readonly template: string;
  /** Runs on an agent, which fetches over HTTP what local workers read from disk. */
  readonly remote: boolean;
  /**
   * In the journal, so the next controller adopts its worker if this one stops: a step's or a plan's, on
   * this host or, once an agent took it, on an agent.
   */
  readonly persisted: boolean;
  /** Its worker runs: a local job's from the start, a remote job's once an agent took it. */
  running: boolean;
  readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
  readonly result: Deferred.Deferred<JobResult>;
  readonly samples: Array<Sample>;
  /** Closes when the job ends, however it ends, which releases what the job holds, such as its deploy lease. */
  readonly scope: Scope.Closeable;
  /** Set by the RPC server while the job holds a deploy lease, and by Leases for an adopted worker that holds one. */
  lease: Lease | undefined;
  /** The number of the last batch of events the RPC server took from the worker. */
  batch?: number;
  /** When the worker wrote the latest log line the RPC server took from it. */
  said?: number;
  /** A local worker that hasn't started yet, such as one whose unit waits to start again. */
  starting?: boolean;
  /** What the worker said its unit held at most, when it finished (`finish`'s `memoryPeakBytes`). */
  memoryPeak?: number;
  /** Adopted after a restart, with its spec as the journal keeps it (`journaled`). */
  readonly adopted?: boolean;
  /** Its worker's result is journaled before the controller answers it (`run`'s `keepsResult`). */
  readonly keepsResult?: boolean;
  /** Lets one batch of the worker's events in at a time (WorkerServer `events`). */
  readonly delivering: Semaphore.Semaphore;
  /** A deploy's point of no return (`run`'s `gate`). Without one, as an adopted job's, it may always pass. */
  readonly gate?: Gate;
}

export interface Usage {
  readonly cpuSeconds: number | null;
  readonly memoryPeakBytes: number | null;
}

/** A worker that kept running while the controller restarted. */
export interface Adopted {
  readonly id: string;
  /** Its job without what the worker fetched as it started, such as secrets and records (`journaled`). */
  readonly spec: Extract<Job, { readonly _tag: "Step" | "Plan" | "Apply" }>;
  readonly pool: Pool;
  readonly startedAt: number;
  /** Where it runs on an agent, or null on this host. */
  readonly placement: Placement | null;
  /**
   * Its worker reported its result before the restart (WorkerServer `finish`), or a plan's died meanwhile,
   * which reattaching returns.
   */
  readonly finished: boolean;
  /** Its worker's result is journaled before the controller answers it (`run`'s `keepsResult`). */
  readonly keepsResult: boolean;
  /** Bytes of this host's memory its slot reserved when it started (`run`'s `reserved`), or null. */
  readonly reserved: number | null;
}

/**
 * A job as the journal keeps it: without its secrets, and a plan's without the records it fetched as it
 * started, which only its worker reads.
 */
const journaled = (spec: Job) =>
  JSON.stringify(
    spec._tag === "Step"
      ? { ...spec, secrets: {} }
      : spec._tag === "Plan"
        ? {
            _tag: spec._tag,
            run: spec.run,
            earlier: spec.earlier ?? null,
          }
        : spec,
  );

/** The outcome of a job whose worker's unit stopped with systemd's `Result`, and gave none itself. */
const diedWith = (result: string): JobResult =>
  result === "oom-kill"
    ? { _tag: "Died", message: "the worker ran out of memory and was killed", killed: true }
    : {
        _tag: "Died",
        message: `the worker exited without a result (${result || "unknown"})`,
        exited: true,
      };

/**
 * The outcome of an adopted job whose worker asked for it only after the restart (WorkerServer `job`): the
 * journal keeps no secrets or records, so the worker never started it, and a new job runs it.
 */
export const notStarted: JobResult = {
  _tag: "Lost",
  message: "the controller restarted before the worker fetched its job",
};

/** Whether a result is `notStarted`, also as the journal keeps it for an Apply job (WorkerServer `job`). */
export const neverStarted = (result: JobResult) =>
  result._tag === notStarted._tag && result.message === notStarted.message;

/**
 * A worker its agent no longer has, as when the agent stayed away past its grace, such as a laptop asleep, or
 * restarted: the agent went, not the work.
 */
export const agentLost: JobResult = { _tag: "Lost", message: "the agent lost the worker" };

/** Whether a job ended because its agent went (`agentLost`), as its host didn't. */
export const agentWent = (result: JobResult) =>
  result._tag === "Lost" && result.message === agentLost.message;

/** Why an agent's worker ended without a result, by the code its agent reported (Agents `run`). */
const lostWith = (code: number, evaluation: boolean): JobResult => ({
  _tag: "Lost",
  message:
    code === -1
      ? agentLost.message
      : code === -2
        ? evaluation
          ? "no agent could evaluate it"
          : "no agent had a free slot"
        : `the worker exited with ${code} on the agent without a result`,
});

/** How long the agents that evaluate may run nothing while an evaluation waits, before the controller evaluates it. */
export const evaluatorWait = "2 minutes";

/**
 * How long past its step's timeout a job may run before the controller stops it. The worker's own timeout
 * fires first and reports what the step did, but it times only the step's body: the job checked out and
 * prepared its workspace before, which took tower over 2 minutes on 3 Dec.
 */
export const timeoutGrace = Duration.minutes(5);

export class Jobs extends Context.Service<
  Jobs,
  {
    /**
     * Runs a job in a worker and waits for its result. Interrupting stops the worker, unless the job is
     * uninterruptible (actions), in which case it is waited for.
     */
    readonly run: (
      spec: Job,
      options: {
        readonly pool: Pool;
        /**
         * A pull request's plan or build evaluation of a project whose flake needs more memory: runs in
         * `calder-job-pr-large@` (a fork's in `calder-job-fork-large@`), which the host gives more than `calder-job-pr@`.
         */
        readonly large?: boolean;
        readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
        /** Runs as the worker starts: here at once, on an agent once one takes the job. */
        readonly onStart?: Effect.Effect<void>;
        /**
         * Actions finish what they started: cancelling waits for them instead of stopping them. A stopping
         * controller leaves a journaled one to the next (`finishing`).
         */
        readonly uninterruptible?: boolean;
        /** Another platform than the controller's runs on an agent of that platform. */
        readonly platform?: string | null;
        /** Runs on an agent even of the controller's platform. */
        readonly agent?: boolean;
        /** Taken only by an agent with a free slot right now; otherwise the job comes back `Lost`. */
        readonly offload?: boolean;
        /**
         * Other systems whose agents may take an offloaded job, or one that waits for an agent that holds it
         * whole, which then runs as a job of the agent's system (`RunInfo.system`), in that system's dev shell.
         */
        readonly systems?: ReadonlyArray<string>;
        /**
         * A build evaluation for an agent of any platform that evaluates (Agents `takesEvaluation`), in the
         * job's pool there: the flake is the run's code, which a pull request's evaluation runs in its sandbox.
         */
        readonly evaluation?: boolean;
        /**
         * Work nobody waits for, such as the nightly audit's (Runs.ts `audit`). An evaluation on an agent
         * runs only while no other evaluation waits, and stops for a job that would wait for its agent
         * (Agents `background`). Here a job of the default branch's pool runs in
         * `calder-job-default-branch-background@`, whose CPU, disk and memory the host keeps small.
         */
        readonly background?: boolean;
        /**
         * A deploy of this host, which only the agent that deploys it takes (Agents `host`): it waits for
         * that agent, however long the host is away.
         */
        readonly host?: string;
        /**
         * A build of this derivation on an agent of `platform` that builds (Agents `build`), in one of its
         * build slots; with `offload`, only if one is free right now.
         */
        readonly build?: string;
        /**
         * Hosts a sandboxed job reaches on private addresses (Task `reach`), which only an agent's egress
         * proxy admits, one per job: it runs on an agent.
         */
        readonly reach?: ReadonlyArray<string>;
        /** Hears what a job that waits for an agent waits for, whenever that changes. */
        readonly onWaiting?: (reason: string) => Effect.Effect<void>;
        /**
         * Bytes the job, or each evaluator of an evaluation, is expected to hold at most on an agent, which
         * reserves it there (Agents `memory`).
         */
        readonly memory?: number | null;
        /** Agents that go first among those that may take it, such as the one with its prepared workspace. */
        readonly prefer?: ReadonlyArray<string>;
        /**
         * For a step that runs on an agent: the directory within the agent's workspaces, such as `pr/t3code`,
         * whose slot its spec's `workspace` names once an agent took it (Agents `run`'s `workspaces`).
         */
        readonly workspaces?: string;
        /** How it goes among the jobs that wait for an agent, as its claim does in the controller's pools (Agents `rank`). */
        readonly rank?: Slots.Rank;
        /** Hears the agent that took it. */
        readonly onAgent?: (agent: string) => Effect.Effect<void>;
        /**
         * Runs once an agent took the adoptable job and it is journaled, before the agent hears of it, with
         * the job's id: a controller that dies after it adopts the worker.
         */
        readonly onPlacing?: (id: string, placement: Placement) => Effect.Effect<void>;
        /** For a job that waits for an agent: completes once it is no longer wanted (Agents `run`'s `withdraw`). */
        readonly withdraw?: Effect.Effect<void>;
        /**
         * A step or a plan whose worker may outlive a restart of the controller, which adopts it instead of
         * stopping it: on this host where workers run in systemd units, and on any agent.
         */
        readonly adoptable?: boolean;
        /** Bytes of this host's memory its slot reserved (Slots `hostGate`), which an adoption reserves again. */
        readonly reserved?: number | null;
        /**
         * Its worker's result is journaled before the controller answers it (WorkerServer `finish`) and kept
         * until the step's outcome commits (Rows `forgetJobs`), so a controller that dies in between doesn't
         * run it again: an action, a deploy or a task that holds a lease, which would repeat what it did.
         * Other jobs only run again, which their keys make cheap.
         */
        readonly keepsResult?: boolean;
        /**
         * The step's timeout in ms (PlannedStep `timeout`): a worker that runs `timeoutGrace` past it is
         * stopped and the job timed out, by the controller's clock, from when its worker started.
         */
        readonly timeout?: number;
        /** A deploy's point of no return, which its worker's calls reach (WorkerServer `stoppable` and `pass`). */
        readonly gate?: Gate;
      },
    ) => Effect.Effect<{ readonly result: JobResult; readonly usage: Usage; readonly id: string }>;
    /** The workers adopted at startup that no step has reattached yet. */
    readonly adopted: () => ReadonlyArray<Adopted>;
    /** Takes over an adopted worker for its step: waits for it like `run` waits for a new one. */
    readonly reattach: (
      id: string,
      onEvent: (event: JobEvent) => Effect.Effect<void>,
      /** The step's timeout in ms, as `run` takes it, counted from when the adopted worker started. */
      timeout?: number,
      /** An action's, which finishes what it started, as `run`'s `uninterruptible`. */
      uninterruptible?: boolean,
    ) => Effect.Effect<{ readonly result: JobResult; readonly usage: Usage; readonly id: string }>;
    /** Completes once an adopted worker finished or was stopped, and what its job held is free again. */
    readonly settled: (id: string) => Effect.Effect<void>;
    /** Completes once an adopted job is let go of: its step took its result, or none will. */
    readonly released: (id: string) => Effect.Effect<void>;
    /** Stops an adopted worker whose job no step takes over, and lets go of it. */
    readonly abandon: (id: string) => Effect.Effect<void>;
    readonly authorize: (id: string, token: string) => Effect.Effect<ActiveJob, Unauthorized>;
    readonly get: (id: string) => ActiveJob | undefined;
    readonly active: () => ReadonlyArray<ActiveJob>;
  }
>()("calder/controller/Jobs") {}

/**
 * The group systemd workers run in, which needs the controller's sockets and token files. Workers in
 * process mode are the controller's own children, whose user may not hand files to that group.
 */
export const workersGroup = (mode: "systemd" | "process") =>
  mode === "systemd" ? groupId("calder-workers") : undefined;

/** The systemd unit a local worker runs in. */
export const unitOf = (template: string, id: string) => `${template}@${id}.service`;

/** How often a worker's unit may time out starting before its job dies. */
const startAttempts = 4;

/**
 * Runs `start`, the `systemctl start` of a worker's unit, until the unit started. systemd gives up on
 * a unit whose start step outlasts its timeout, as on a host whose job slice is out of memory: the
 * job's code never ran, so the unit starts again after 15 s, 30 s and 60 s, and an error of the host
 * doesn't become the step's. A unit that failed otherwise may have run, so it doesn't start again.
 * `result` tells the unit's `Result`. The wait may be interrupted even where the job may not, and so
 * may a retry's start once it succeeded, so a cancelled deploy stops. Returns why the unit didn't start,
 * its cause first, since Calder's comment cuts reasons at 120 characters.
 */
export const startUnit = <E, R>(
  start: Effect.Effect<{ readonly exitCode: number; readonly stderr: string }, E, R>,
  result: Effect.Effect<string, E, R>,
  log: (text: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const { exitCode, stderr } = yield* start;

      if (exitCode === 0) {
        if (attempt > 1) yield* Effect.interruptible(Effect.void);

        return undefined;
      }

      const unitResult = (yield* result) || "unknown";

      const line =
        stderr.trim().split("\n")[0]!.replace(/\.$/, "") || `systemctl exited with ${exitCode}`;

      // A host from before a pool existed, such as forks', runs none of its jobs. systemd asks polkit before it
      // looks the unit up, so such a host denies the start rather than say the unit is missing.
      const missing =
        /^Failed to start (calder-job-[\w-]+)@\S*: (Access denied|Interactive authentication required)$/.exec(
          line,
        );

      if (missing !== null)
        return `the host has no ${missing[1]}@ unit the controller may start: ${missing[2]}`;
      const said = /^Job for (\S+) failed because (.+)$/.exec(line);
      const cause = said?.[2] ?? line;
      const where = said === null ? `result ${unitResult}` : `result ${unitResult}, ${said[1]}`;

      if (unitResult !== "timeout") return `${cause} (${where})`;

      if (attempt === startAttempts) return `${cause}, tried ${startAttempts} times (${where})`;
      const seconds = 15 * 2 ** (attempt - 1);
      yield* log(`the worker didn't start: ${cause} (${where}); starting it again in ${seconds} s`);
      yield* Effect.interruptible(Effect.sleep(`${seconds} seconds`));
    }
  });

type UnitState =
  | { readonly _tag: "Alive" }
  | { readonly _tag: "Stopped"; readonly result: string }
  | { readonly _tag: "Unknown"; readonly reason: string };

const parseCpuUsec = (stat: string) => Number(/usage_usec (\d+)/.exec(stat)?.[1] ?? 0);

const cgroups = "/sys/fs/cgroup";

const readNumber = (path: string) => {
  try {
    return Number(readFileSync(path, "utf8").trim());
  } catch {
    return null;
  }
};

const readText = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

export const layer = Layer.effect(Jobs)(
  Effect.gen(function* () {
    const config = yield* Config;
    const agents = yield* Agents;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const sql = yield* SqlClient.SqlClient;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /** Drops a job's row, however often that takes, as on a full disk. */
    const erased = (row: Effect.Effect<unknown, unknown, SqlClient.SqlClient>) =>
      db(row).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("could not drop a job from the journal, so it tries again", cause),
        ),
        Effect.exit,
        Effect.repeat({ until: Exit.isSuccess, schedule: Schedule.spaced("5 seconds") }),
        Effect.asVoid,
      );

    /**
     * Drops a job's row, but waits for the first try alone: what the job holds goes now. It goes on trying, or a restart
     * would adopt the job from it, beside whoever holds its deploy lease by then.
     */
    const erase = (row: Effect.Effect<unknown, unknown, SqlClient.SqlClient>) =>
      Effect.exit(db(row)).pipe(
        Effect.flatMap((first) =>
          Exit.isSuccess(first) ? Effect.void : Effect.asVoid(Effect.forkDetach(erased(row))),
        ),
      );

    const jobs = new Map<string, ActiveJob>();
    // Workers outlive a stopping controller; the next one adopts or stops them. Effect interrupts every fiber
    // on the signal, and only this tells that apart from cancelling a job.
    let stopping = false;
    const stopped = Deferred.makeUnsafe<void>();

    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        stopping = true;
        Deferred.doneUnsafe(stopped, Exit.void);
      });
    const jobsDir = join(config.runtimeDir, "jobs");
    mkdirSync(jobsDir, { recursive: true, mode: 0o751 });
    // systemd creates the runtime directory with the controller's own group; workers need to reach the
    // socket and their token files in it.
    const workers = workersGroup(config.jobs.mode);

    if (workers !== undefined) {
      chownSync(config.runtimeDir, process.getuid!(), workers);
      chmodSync(config.runtimeDir, 0o750);
      chownSync(jobsDir, process.getuid!(), workers);
      chmodSync(jobsDir, 0o750);
    }

    const exec = (argv: ReadonlyArray<string>) =>
      Exec.exec(argv).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    // With a headroom, this host admits its jobs by its memory (Runs `hostMemory`), and they run in their
    // pool's uncapped unit, which the host defines only then: an older controller, whose config lacks it,
    // starts the capped ones. An uncapped unit is as large as a large one. Background work keeps to its own
    // small unit either way.
    const templateOf = (pool: Pool, large: boolean, background = false) =>
      background && pool === "default-branch"
        ? "calder-job-default-branch-background"
        : config.jobs.headroom !== undefined
          ? `calder-job-${pool}-uncapped`
          : `calder-job-${pool}${large && sandboxed(pool) ? "-large" : ""}`;

    const groupOf = (pool: Pool) => groupId(`calder-${pool}`);

    const cgroupOf = (template: string, id: string) =>
      exec(["systemctl", "show", "-p", "ControlGroup", "--value", unitOf(template, id)]).pipe(
        Effect.map((r) => (r.stdout.trim() === "" ? undefined : join(cgroups, r.stdout.trim()))),
      );

    /**
     * What systemd says of the unit. A probe that fails, as `systemctl` does while D-Bus is too busy to
     * answer on a loaded host, says nothing: systemd reports a unit that stopped, and one it doesn't know,
     * as `inactive` or `failed`.
     */
    const unitState = (template: string, id: string) =>
      exec(["systemctl", "show", "-p", "ActiveState", "-p", "Result", unitOf(template, id)]).pipe(
        Effect.map((r): UnitState => {
          const active = /^ActiveState=(.+)$/m.exec(r.stdout)?.[1];

          if (r.exitCode !== 0 || active === undefined)
            return {
              _tag: "Unknown",
              reason: r.stderr.trim().split("\n")[0] || `systemctl exited with ${r.exitCode}`,
            };

          return active === "inactive" || active === "failed"
            ? { _tag: "Stopped", result: /^Result=(.*)$/m.exec(r.stdout)?.[1] ?? "" }
            : { _tag: "Alive" };
        }),
        Effect.catch((error) =>
          Effect.succeed<UnitState>({ _tag: "Unknown", reason: error.message }),
        ),
      );

    /** Samples a local worker's cgroup while it runs, and turns a unit that died without a result into one. */
    const follow = (job: ActiveJob) =>
      Effect.gen(function* () {
        // A unit's cgroup counts CPU from the unit's start, adopted or not.
        const cpuStart = 0;
        let cpuLast: { usec: number; at: number } | null = null;
        let cgroup: string | undefined;
        // What the unit was read to hold (MemoryNeed `add`).
        let samples: MemoryNeed.Samples | null = null;

        const sample = Effect.gen(function* () {
          cgroup ??= yield* cgroupOf(job.template, job.id);

          if (cgroup === undefined) return;
          const usec = parseCpuUsec(readText(join(cgroup, "cpu.stat")) ?? "");
          const read = MemoryNeed.reading(cgroup);
          const memory = read?.current ?? readNumber(join(cgroup, "memory.current")) ?? 0;
          samples = MemoryNeed.add(samples, read);
          const now = Date.now();

          const percent =
            cpuLast === null ? 0 : ((usec - cpuLast.usec) / 1000 / (now - cpuLast.at)) * 100;

          cpuLast = { usec, at: now };
          job.samples.push({
            timestamp: now,
            cpuPercent: Math.round(percent),
            memoryBytes: memory,
          });

          if (job.samples.length > 1800) job.samples.shift();
        });

        let memoryPeak: number | null = null;
        const start = Date.now();

        // What the job needs (MemoryNeed): the most it held, or more for one starved at a memory limit.
        const finalUsage = Effect.sync((): Usage => {
          if (cgroup !== undefined)
            memoryPeak =
              MemoryNeed.of(cgroup.slice(cgroups.length), Date.now() - start, cgroups, samples)
                ?.bytes ?? memoryPeak;
          const cpuSeconds = cpuLast === null ? null : (cpuLast.usec - cpuStart) / 1e6;

          return {
            cpuSeconds,
            memoryPeakBytes: memoryPeak ?? Math.max(0, ...job.samples.map((s) => s.memoryBytes)),
          };
        });

        const unit = unitOf(job.template, job.id);
        // Probes in a row that got no answer. A worker that ends while systemd can't say so ends at the next
        // answer, by its step's timeout (`expire`), or by its own result, which comes without systemd.
        let failed = 0;

        const watch = Effect.gen(function* () {
          yield* sample.pipe(Effect.ignore);
          const state = yield* unitState(job.template, job.id);

          if (state._tag === "Unknown") {
            if (failed++ === 0)
              yield* Effect.logWarning(
                `systemd didn't say how ${unit} is, so its worker counts as running: ${state.reason}`,
              );

            return;
          }

          if (failed > 0) {
            yield* Effect.logInfo(
              `systemd said how ${unit} is again after ${failed} failed probes`,
            );
            failed = 0;
          }

          if (state._tag === "Stopped") {
            yield* Effect.sleep("1 second");
            const done = yield* Deferred.poll(job.result);

            if (Option.isNone(done)) {
              yield* Deferred.succeed(job.result, diedWith(state.result));
            }
          }
        }).pipe(Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);

        const fiber = yield* watch;
        const value = yield* Deferred.await(job.result);
        // A `systemctl show` that hangs, as while systemd is busy, must not hold a job that has its result.
        yield* sample.pipe(Effect.timeout("10 seconds"), Effect.ignore);
        yield* Fiber.interrupt(fiber);

        return { result: value, usage: yield* finalUsage };
      });

    /**
     * Runs `body` to its end and waits for it, as a cancel does, unless the controller stops: that stops
     * waiting and leaves the job's worker to the next one. Nothing interrupts the body, so it never stops
     * the worker.
     */
    const finishing = <A>(body: Effect.Effect<A>) =>
      Effect.flatMap(Effect.forkDetach(Effect.uninterruptible(body)), (fiber) =>
        Effect.uninterruptible(
          Effect.raceFirst(
            Fiber.join(fiber),
            Deferred.await(stopped).pipe(Effect.andThen(Effect.interrupt)),
          ),
        ),
      );

    /**
     * Whether the agent of a job's worker is connected, which then stops the worker; one that is away hears
     * the order once it is back.
     */
    const stopOnAgent = (id: string) =>
      Effect.sync(() =>
        agents.usage().some((a) => a.name === agents.agentOf(id) && a.connected),
      ).pipe(Effect.tap(() => agents.stop(id)));

    /** Whether `systemctl stop` stopped the unit. */
    const stopUnit = (template: string, id: string) =>
      exec(["systemctl", "stop", unitOf(template, id)]).pipe(
        Effect.map((r) => r.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Times the job out `timeoutGrace` past the step's `timeout`, `left` ms from now, unless it ended by
     * then, and stops its worker. The worker's own timeout can't end a job whose worker hangs, or whose end
     * its agent never reports.
     */
    const expire = (
      result: Deferred.Deferred<JobResult>,
      timeout: number,
      left: number,
      /** Whether the worker stopped, as far as the controller can tell. */
      stop: Effect.Effect<boolean>,
      onEvent: (event: JobEvent) => Effect.Effect<void>,
    ) => {
      const after = Duration.format(Duration.millis(timeout));
      const grace = Duration.format(timeoutGrace);

      const timedOut: JobResult = {
        _tag: "Failed",
        error: Values.encode(Calder.TimedOut.make({ after })),
        tag: "TimedOut",
        message: `timed out after ${after}: its worker hadn't ended ${grace} after that, so the controller stops it`,
        key: null,
        outputs: {},
      };

      return Effect.sleep(Duration.millis(Math.max(0, left))).pipe(
        Effect.andThen(
          // Once the result is in, the job's scope closes, which waits for the stop.
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (Deferred.isDoneUnsafe(result)) return;
              yield* onEvent({
                _tag: "Log",
                stream: "calder",
                text: `the worker hadn't ended ${grace} after the step's timeout of ${after}, so the controller stops it`,
                timestamp: Date.now(),
              });

              if (!(yield* Deferred.succeed(result, timedOut))) return;

              // The step ends either way: a `systemctl stop` that fails or hangs, as while a host switch stops
              // polkit, must not hold it.
              const stopped = yield* Effect.timeoutOption(stop, "2 minutes");

              if (Option.isNone(stopped) || !stopped.value)
                yield* onEvent({
                  _tag: "Log",
                  stream: "calder",
                  text: "the controller couldn't stop the worker, which may still run",
                  timestamp: Date.now(),
                });
            }),
          ),
        ),
        Effect.forkScoped,
      );
    };

    // Workers the last controller left running: adopt those whose units still run or that an agent took,
    // and stop the rest.
    const adoptable = new Map<string, Adopted>();

    const sinks = new Map<
      string,
      { buffer: Array<JobEvent>; target: ((event: JobEvent) => Effect.Effect<void>) | undefined }
    >();

    const settledOf = new Map<string, Deferred.Deferred<void>>();
    const releasedOf = new Map<string, Deferred.Deferred<void>>();

    const forget = (id: string) =>
      Effect.gen(function* () {
        const job = jobs.get(id);
        // Forgotten before what it holds goes, as in `run`'s cleanup.
        jobs.delete(id);
        adoptable.delete(id);
        sinks.delete(id);
        // One that reported its result keeps its row until its step's outcome commits (Rows `forgetJobs`).
        yield* erase(sql`delete from jobs where id = ${id} and result is null`);

        if (job !== undefined) yield* Scope.close(job.scope, Exit.void);

        for (const done of [settledOf.get(id), releasedOf.get(id)])
          if (done !== undefined) yield* Deferred.succeed(done, undefined);
      });

    const rows = yield* db(
      sql<{
        id: string;
        token_hash: string;
        pool: Pool;
        template: string | null;
        spec: string;
        created_at: number;
        said: number | null;
        remote: number;
        placed: string | null;
        result: string | null;
        keeps: number;
        reserved: number | null;
      }>`select * from jobs`,
    );

    for (const row of rows) {
      const spec = JSON.parse(row.spec) as Job;
      const template = row.template ?? templateOf(row.pool, false);
      const placed = row.placed === null ? null : (JSON.parse(row.placed) as Placement);

      // Its spec names the slot it holds on its agent.
      const placement =
        placed === null || spec._tag !== "Step" || spec.workspace === null
          ? placed
          : { ...placed, workspace: spec.workspace };

      const reported = row.result === null ? null : (JSON.parse(row.result) as JobResult);

      const state =
        reported === null && row.remote !== 1 && config.jobs.mode === "systemd"
          ? yield* unitState(template, row.id)
          : undefined;

      // A plan's worker that died while no controller ran is one of its run's tries (Runs.ts `plan`). One
      // whose unit ended well had reported its plan, which the journal doesn't keep, so it starts over, as
      // one of a unit systemd no longer knows does.
      const finished =
        reported ??
        (spec._tag === "Plan" &&
        state?._tag === "Stopped" &&
        !["", "success"].includes(state.result)
          ? diedWith(state.result)
          : null);

      // An agent's job no agent took has no worker; a local one's unit may have ended since. One whose worker
      // reported its result goes on to its step however its worker ended.
      const running =
        spec._tag !== "Generate" &&
        spec._tag !== "Regenerate" &&
        (finished !== null ||
          (row.remote === 1
            ? placement !== null
            : // One systemd can't tell about is adopted, and its step watches it like any other.
              state !== undefined && state._tag !== "Stopped"));

      if (!running) {
        yield* db(sql`delete from jobs where id = ${row.id}`);
        continue;
      }

      // What its worker sent that its step's outcome reads, to replay as its step reattaches, and the last
      // batch taken, which the worker doesn't send again.
      const sent = yield* db(
        sql<{
          batch: number | null;
          events: string;
        }>`select batch, events from job_events where job_id = ${row.id} order by rowid`,
      );

      const sink = {
        buffer: sent.flatMap((e) => JSON.parse(e.events) as Array<JobEvent>),
        target: undefined as ((event: JobEvent) => Effect.Effect<void>) | undefined,
      };

      const batch = Math.max(0, ...sent.map((e) => e.batch ?? 0));
      const result = Deferred.makeUnsafe<JobResult>();

      if (finished !== null) Deferred.doneUnsafe(result, Effect.succeed(finished));
      const settled = Deferred.makeUnsafe<void>();
      const scope = yield* Scope.make();
      sinks.set(row.id, sink);
      settledOf.set(row.id, settled);
      releasedOf.set(row.id, Deferred.makeUnsafe<void>());
      adoptable.set(row.id, {
        id: row.id,
        spec,
        pool: row.pool,
        startedAt: row.created_at,
        placement,
        finished: finished !== null,
        keepsResult: row.keeps === 1,
        reserved: row.reserved,
      });
      jobs.set(row.id, {
        id: row.id,
        tokenHash: row.token_hash,
        spec,
        pool: row.pool,
        template,
        remote: placement !== null,
        persisted: true,
        running: true,
        onEvent: (event) => sink.target?.(event) ?? Effect.sync(() => sink.buffer.push(event)),
        result,
        samples: [],
        scope,
        lease: undefined,
        delivering: Semaphore.makeUnsafe(1),
        adopted: true,
        keepsResult: row.keeps === 1,
        ...(batch === 0 ? {} : { batch }),
        ...(row.said === null ? {} : { said: row.said }),
      });

      // Until its step comes, only its result waits: what else it held goes as its worker finishes, such as its
      // slot and its deploy lease. Its step (`reattach`) lets go of them itself, once a worker that timed out stopped.
      yield* Deferred.await(result).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (stopping || !adoptable.has(row.id)) return Effect.void;
            // Before the next holder gets the lease: it lets a worker publish a release.
            jobs.get(row.id)!.lease = undefined;

            return Effect.andThen(
              Scope.close(scope, Exit.void),
              Deferred.succeed(settled, undefined),
            );
          }),
        ),
        Effect.forkScoped,
      );

      // Its agent reports whether it still runs once it connects, and when it exits.
      if (placement !== null)
        yield* (yield* agents.adopt(row.id, placement)).pipe(
          Effect.flatMap((code) =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(Deferred.succeed(result, lostWith(code, placement.evaluation))),
            ),
          ),
          Effect.forkScoped,
        );
    }

    if (config.jobs.mode === "systemd") {
      const listed = yield* exec([
        "systemctl",
        "list-units",
        "--all",
        "--plain",
        "--no-legend",
        "calder-job-pr@*.service",
        "calder-job-pr-large@*.service",
        "calder-job-fork@*.service",
        "calder-job-fork-large@*.service",
        "calder-job-trusted@*.service",
        "calder-job-default-branch@*.service",
        "calder-job-*-uncapped@*.service",
        "calder-job-default-branch-background@*.service",
      ]);

      const kept = new Set(
        [...adoptable.values()].map((a) => unitOf(jobs.get(a.id)!.template, a.id)),
      );

      const orphans = listed.stdout
        .split("\n")
        .map((l) => l.trim().split(/\s+/)[0] ?? "")
        .filter((u) => u.startsWith("calder-job-") && !kept.has(u));

      if (orphans.length > 0) yield* exec(["systemctl", "stop", ...orphans]).pipe(Effect.ignore);
    }

    const abandon = (id: string) =>
      Effect.gen(function* () {
        // Claimed before it stops the worker, so no step reattaches to it meanwhile.
        if (!adoptable.delete(id)) return;
        const job = jobs.get(id);

        if (job?.remote === true) yield* agents.stop(id);
        else if (job !== undefined) yield* stopUnit(job.template, id);
        yield* erase(sql`delete from jobs where id = ${id}`);
        yield* forget(id);
      });

    /** Whether an adopted job's worker reported a result that its step may still take, since its run goes on. */
    const awaited = ({ id, spec }: Adopted) =>
      Effect.gen(function* () {
        const result = jobs.get(id)?.result;

        // Gone if its step took it, or another let go of it, while the sweep waited for one before.
        if (result === undefined || spec._tag === "Apply" || !Deferred.isDoneUnsafe(result))
          return false;
        const { _tag } = yield* Deferred.await(result);

        if (_tag === "Lost" || _tag === "Died") return false;

        return (
          (yield* db(sql`select 1 from runs where id = ${spec.run.id} and finished_at is null`))
            .length > 0
        );
      });

    if (adoptable.size > 0) yield* Effect.logInfo(`adopted ${adoptable.size} running workers`);
    // A job reattaches within seconds of the restart; a worker none claims is of no use. A result is: its step
    // may come later, as on 24 Dec, when srv-2's busy disk held it for 11 minutes, and would run again without it.
    yield* Effect.suspend(() =>
      Effect.forEach(
        [...adoptable.values()],
        (a) => Effect.flatMap(awaited(a), (keep) => (keep ? Effect.void : abandon(a.id))),
        { discard: true },
      ),
    ).pipe(
      Effect.delay("10 minutes"),
      Effect.repeat({ while: () => adoptable.size > 0 }),
      Effect.forkScoped,
    );

    const run: Jobs["Service"]["run"] = (spec, options) =>
      Effect.gen(function* () {
        const id = randomBytes(8).toString("hex");
        const token = randomBytes(32).toString("hex");
        const result = yield* Deferred.make<JobResult>();
        const platform = options.platform ?? config.system;

        const remote =
          options.agent === true ||
          options.evaluation === true ||
          options.host !== undefined ||
          options.build !== undefined ||
          (options.reach?.length ?? 0) > 0 ||
          platform !== config.system;

        // An agent's worker outlives the controller wherever workers run here.
        const persisted =
          options.adoptable === true &&
          spec._tag !== "Generate" &&
          spec._tag !== "Regenerate" &&
          (remote || config.jobs.mode === "systemd");

        const job: ActiveJob = {
          id,
          tokenHash: sha256(token),
          spec,
          pool: options.pool,
          template: templateOf(options.pool, options.large === true, options.background === true),
          remote,
          persisted,
          running: !remote,
          starting: !remote,
          onEvent: options.onEvent,
          result,
          samples: [],
          scope: yield* Scope.make(),
          lease: undefined,
          delivering: Semaphore.makeUnsafe(1),
          ...(options.gate === undefined ? {} : { gate: options.gate }),
          keepsResult: persisted && options.keepsResult === true,
        };

        const tokenFile = join(jobsDir, `${id}.token`);

        const start = Effect.gen(function* () {
          jobs.set(id, job);
          writeFileSync(tokenFile, token, { mode: 0o640 });
          const gid = groupOf(options.pool);

          if (gid !== undefined && config.jobs.mode === "systemd")
            chownSync(tokenFile, process.getuid!(), gid);

          // An agent's job is journaled as it waits, and placed once an agent took it (`placing`).
          if (persisted) {
            yield* db(sql`insert into jobs (id, token_hash, pool, template, spec, created_at, remote, keeps, reserved)
            values (${id}, ${job.tokenHash}, ${options.pool}, ${job.template}, ${journaled(spec)}, ${Date.now()}, ${remote ? 1 : 0},
              ${job.keepsResult === true ? 1 : 0}, ${options.reserved ?? null})`);
          }
        });

        const onStart = options.onStart ?? Effect.void;

        /** Out of the jobs and the journal; `withResult` also drops a result its worker reported. */
        const forgetting = (withResult: boolean) =>
          Effect.gen(function* () {
            jobs.delete(id);

            if (existsSync(tokenFile)) rmSync(tokenFile);

            // One that reported its result keeps its row until its step's outcome commits (Rows `forgetJobs`).
            // A supersede goes on only without the row, or a restart would adopt the job and let it pass (Gate `withdraw`).
            if (persisted && withResult) yield* erased(sql`delete from jobs where id = ${id}`);
            else if (persisted)
              yield* erase(sql`delete from jobs where id = ${id} and result is null`);
          });

        const forget = forgetting(false);
        // A supersede that withdraws it forgets it at once, whatever its worker does meanwhile, and what it
        // reported no longer counts, so no restart replays it.
        options.gate?.forgets(forgetting(true));

        // A worker the next controller adopts keeps what its job's scope holds, such as the deploy lease.
        // Otherwise the job is forgotten before that goes: a worker that asks to pass its point of no return
        // once a newer run holds the lease is refused, and no restart adopts it (WorkerServer `pass`).
        const cleanup = Effect.gen(function* () {
          if (stopping && persisted) return;
          yield* forget;
          yield* Scope.close(job.scope, Exit.void);
        });

        // A stopping controller leaves its local workers, and the agents' it journaled, to the next one, which
        // adopts what may outlive it and stops the rest: `systemctl stop` needs polkit, which the host switch
        // that stops the controller stops too. A process-mode worker stops with the job's scope.
        const stop = remote
          ? Effect.suspend(() => (stopping && persisted ? Effect.succeed(true) : stopOnAgent(id)))
          : config.jobs.mode === "systemd"
            ? Effect.suspend(() => (stopping ? Effect.succeed(true) : stopUnit(job.template, id)))
            : Effect.succeed(true);

        // Starts once the worker runs. A local worker in process mode is the controller's child, which closing the
        // job's scope stops.
        const timed =
          options.timeout === undefined
            ? Effect.void
            : Effect.asVoid(
                expire(
                  result,
                  options.timeout,
                  options.timeout + Duration.toMillis(timeoutGrace),
                  stop,
                  options.onEvent,
                ),
              );

        let usage: Usage = { cpuSeconds: null, memoryPeakBytes: null };

        const systemd = Effect.gen(function* () {
          // Without --no-block this returns once systemd has executed the worker (Type=exec), so the unit
          // is active when the watch below first looks.
          yield* onStart;

          const log = (text: string) =>
            options.onEvent({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

          const unitResult = Effect.map(unitState(job.template, id), (state) =>
            state._tag === "Stopped" ? state.result : "",
          );

          const failed = yield* startUnit(
            exec(["systemctl", "start", unitOf(job.template, id)]),
            unitResult,
            log,
          );

          job.starting = false;

          if (failed !== undefined)
            return {
              _tag: "Died",
              message: `could not start the worker: ${failed}`,
            } satisfies JobResult;

          // An adopted worker's timeout counts from here (`reattach`), not from the starts that timed out.
          if (persisted)
            yield* db(sql`update jobs set created_at = ${Date.now()} where id = ${id}`);
          yield* timed;
          const followed = yield* follow(job);
          usage = followed.usage;

          return followed.result;
        });

        const processMode = Effect.gen(function* () {
          const [command, ...args] = config.workerCommand;
          yield* onStart;

          const handle = yield* spawner.spawn(
            ChildProcess.make(command!, [...args, "worker", id], {
              env: {
                CALDER_SOCKET: join(config.runtimeDir, "worker.sock"),
                CALDER_TOKEN_FILE: tokenFile,
              },
              extendEnv: true,
              stdout: "inherit",
              stderr: "inherit",
              detached: true,
              forceKillAfter: "10 seconds",
            }),
          );

          job.starting = false;
          yield* timed;

          const exited = yield* handle.exitCode.pipe(
            Effect.flatMap((code) =>
              Effect.sleep("500 millis").pipe(
                Effect.andThen(
                  Deferred.succeed(result, {
                    _tag: "Died",
                    message: `the worker exited with ${code} without a result`,
                    exited: true,
                  }),
                ),
              ),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );

          const value = yield* Deferred.await(result);
          yield* Fiber.interrupt(exited);

          return value;
        });

        const agentMode = Effect.gen(function* () {
          // The agent takes the job in the fiber that waits for its exit, which ends before the job does.
          const scope = yield* Scope.Scope;

          const log = (text: string) =>
            options.onEvent({ _tag: "Log", stream: "calder", text, timestamp: Date.now() });

          // An offloaded job never waits: no agent takes it, and it runs here.
          if (options.host !== undefined) yield* log(`waiting for ${options.host}'s agent`);
          else if (options.offload !== true) {
            const evaluation = options.evaluation === true;

            const stale = agents
              .usage()
              .filter(
                (a) =>
                  a.connected &&
                  !a.current &&
                  (evaluation ? a.evaluator || a.evaluates : a.platform === platform),
              );

            const why = stale
              .map(
                (a) =>
                  `; ${a.name} has compatibility version ${a.compatibility}, not ${compatibility}, and gets no jobs`,
              )
              .join("");

            yield* log(
              `waiting for ${evaluation ? "an evaluator agent" : options.build !== undefined ? `a ${platform} agent that builds` : `a ${platform} agent`}${why}`,
            );
          }

          const exited = yield* agents
            .run({ id, token }, platform, {
              pool: options.pool,
              wait: options.offload !== true,
              also: options.systems ?? [],
              // An evaluation keeps the controller's system: it evaluates attribute paths that name theirs,
              // and its footprint records count for the controller's plans only under the controller's
              // context (Resolve.ts `evaluationContext`), which the system is part of.
              assigned: (agent) => {
                if (job.spec._tag === "Apply") return;

                if (
                  agent.memory !== null &&
                  job.spec._tag === "Step" &&
                  job.spec.evaluate !== undefined
                )
                  job.spec = {
                    ...job.spec,
                    evaluate: { ...job.spec.evaluate, memory: agent.memory },
                  };

                if (options.evaluation !== true && agent.platform !== job.spec.run.system)
                  job.spec = { ...job.spec, run: { ...job.spec.run, system: agent.platform } };

                if (agent.workspace !== null && job.spec._tag === "Step")
                  job.spec = { ...job.spec, workspace: agent.workspace };
              },
              ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
              evaluation: options.evaluation === true,
              background: options.background === true,
              ...(options.host === undefined ? {} : { host: options.host }),
              ...(options.build === undefined ? {} : { build: options.build }),
              ...((options.reach?.length ?? 0) === 0 ? {} : { reach: options.reach }),
              secretless: job.spec._tag === "Step" && Object.keys(job.spec.secrets).length === 0,
              memory: options.memory ?? null,
              evaluators: Evaluators.most(attributes(job.spec)),
              prefer: options.prefer ?? [],
              ...(options.withdraw === undefined ? {} : { withdraw: options.withdraw }),
              ...(options.rank === undefined ? {} : { rank: options.rank }),
              // The controller evaluates what no agent takes soon, as it did before agents evaluated.
              ...(options.evaluation === true ? { within: evaluatorWait } : {}),
              // With the system its agent gave it (`assigned`), and when its timeout starts counting.
              ...(persisted
                ? {
                    placing: (placement: Placement) =>
                      db(
                        sql`update jobs set placed = ${JSON.stringify(placement)}, spec = ${journaled(job.spec)},
                        created_at = ${Date.now()} where id = ${id}`,
                      ).pipe(Effect.andThen(options.onPlacing?.(id, placement) ?? Effect.void)),
                  }
                : {}),
              onPlaced: (agent) =>
                Effect.sync(() => (job.running = true)).pipe(
                  Effect.andThen(Effect.provideService(timed, Scope.Scope, scope)),
                  Effect.andThen(options.onAgent?.(agent) ?? Effect.void),
                  Effect.andThen(
                    options.host !== undefined
                      ? log(`deploying through ${agent}`)
                      : options.evaluation === true
                        ? log(`evaluating on ${agent}`)
                        : options.build !== undefined
                          ? log(`building on ${agent}`)
                          : job.spec._tag !== "Apply" && job.spec.run.system !== platform
                            ? log(
                                `running on ${agent}, a ${job.spec.run.system} agent, in its dev shell`,
                              )
                            : Effect.void,
                  ),
                  Effect.andThen(onStart),
                ),
              ...(options.onWaiting === undefined ? {} : { onWaiting: options.onWaiting }),
              onLog: log,
            })
            .pipe(
              Effect.flatMap((code) =>
                Effect.sleep("1 second").pipe(
                  Effect.andThen(
                    Deferred.succeed(result, lostWith(code, options.evaluation === true)),
                  ),
                ),
              ),
              Effect.forkScoped,
            );

          const value = yield* Deferred.await(result);
          yield* Fiber.interrupt(exited);
          usage = { cpuSeconds: null, memoryPeakBytes: job.memoryPeak ?? null };

          return value;
        });

        const body = Effect.scoped(
          (remote ? agentMode : config.jobs.mode === "systemd" ? systemd : processMode).pipe(
            Effect.onInterrupt(() => stop),
          ),
        ).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              _tag: "Died",
              message: `the worker failed to run: ${error.message}`,
            } satisfies JobResult),
          ),
        );

        const value = yield* Effect.acquireUseRelease(
          start,
          () =>
            options.uninterruptible !== true
              ? body
              : persisted
                ? finishing(body)
                : Effect.uninterruptible(body),
          () => cleanup,
        );

        return { result: value, usage, id };
      });

    const reattach: Jobs["Service"]["reattach"] = (id, onEvent, timeout, uninterruptible) =>
      // Taken over and given its stop and cleanup in one step, so an interrupt at any point after, as
      // while its events replay, stops it and lets it go.
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const job = jobs.get(id);
          const sink = sinks.get(id);
          const startedAt = adoptable.get(id)?.startedAt;

          if (job === undefined || sink === undefined || !adoptable.delete(id)) {
            return {
              result: { _tag: "Died", message: "the adopted worker is gone" } satisfies JobResult,
              usage: { cpuSeconds: null, memoryPeakBytes: null },
              id,
            };
          }

          const stop = Effect.suspend(() =>
            stopping
              ? Effect.succeed(true)
              : job.remote
                ? stopOnAgent(id)
                : stopUnit(job.template, id),
          );

          // An agent's worker reports what it held as it finishes (WorkerServer `finish`).
          const awaited = Deferred.await(job.result).pipe(
            Effect.map((result) => ({
              result,
              usage: { cpuSeconds: null, memoryPeakBytes: job.memoryPeak ?? null },
            })),
          );

          const timed =
            timeout === undefined || startedAt === undefined
              ? Effect.void
              : expire(
                  job.result,
                  timeout,
                  startedAt + timeout + Duration.toMillis(timeoutGrace) - Date.now(),
                  stop,
                  onEvent,
                );

          const followed = Effect.gen(function* () {
            // Events that come while the buffer is replayed join it, and nothing runs between its last look
            // and the step taking them directly.
            while (sink.buffer.length > 0) yield* onEvent(sink.buffer.shift()!);
            sink.target = onEvent;

            return yield* Effect.scoped(Effect.andThen(timed, job.remote ? awaited : follow(job)));
          }).pipe(Effect.onInterrupt(() => stop));

          const done = yield* restore(
            uninterruptible === true ? finishing(followed) : followed,
          ).pipe(Effect.ensuring(Effect.suspend(() => (stopping ? Effect.void : forget(id)))));

          return { ...done, id };
        }),
      );

    return {
      run,
      adopted: () => [...adoptable.values()],
      reattach,
      abandon,
      settled: (id) => {
        const settled = settledOf.get(id);

        return settled === undefined ? Effect.void : Deferred.await(settled);
      },
      released: (id) => {
        const released = releasedOf.get(id);

        return released === undefined ? Effect.void : Deferred.await(released);
      },
      authorize: (id, token) => {
        const job = jobs.get(id);

        return job !== undefined && job.tokenHash === sha256(token)
          ? Effect.succeed(job)
          : Effect.fail(Unauthorized.make({ reason: "unknown job or wrong token" }));
      },
      get: (id) => jobs.get(id),
      active: () => [...jobs.values()],
    };
  }),
);
