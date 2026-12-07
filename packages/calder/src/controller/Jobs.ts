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
import * as Exec from "#/Exec.ts";
import { groupId } from "#/Groups.ts";
import { sha256 } from "#/Keys.ts";
import * as MemoryNeed from "#/MemoryNeed.ts";
import type { Job, JobEvent, JobResult, Pool } from "#/Protocol.ts";
import { compatibility, sandboxed, Unauthorized } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Agents } from "./Agents.ts";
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
  /** A local step's worker in the journal, which the next controller adopts if this one stops. */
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
}

export interface Usage {
  readonly cpuSeconds: number | null;
  readonly memoryPeakBytes: number | null;
}

/** A worker that kept running while the controller restarted. */
export interface Adopted {
  readonly id: string;
  readonly spec: Extract<Job, { readonly _tag: "Step" }>;
  readonly pool: Pool;
  readonly startedAt: number;
}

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
        /** Actions finish what they started: cancelling waits for them instead of stopping them. */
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
        /** Hears what a job that waits for an agent waits for, whenever that changes. */
        readonly onWaiting?: (reason: string) => Effect.Effect<void>;
        /** Bytes the job is expected to hold at most on an agent, which reserves it there (Agents `memory`). */
        readonly memory?: number | null;
        /** Agents that go first among those that may take it, such as the one with its prepared workspace. */
        readonly prefer?: ReadonlyArray<string>;
        /** Hears the agent that took it. */
        readonly onAgent?: (agent: string) => Effect.Effect<void>;
        /** A local step that may outlive a restart of the controller, which adopts it instead of stopping it. */
        readonly adoptable?: boolean;
        /**
         * The step's timeout in ms (PlannedStep `timeout`): a worker that runs `timeoutGrace` past it is
         * stopped and the job timed out, by the controller's clock, from when its worker started.
         */
        readonly timeout?: number;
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
    ) => Effect.Effect<{ readonly result: JobResult; readonly usage: Usage; readonly id: string }>;
    /** Completes once an adopted worker finished, was stopped, or was given up for lack of a step. */
    readonly settled: (id: string) => Effect.Effect<void>;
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

    const jobs = new Map<string, ActiveJob>();
    // Workers outlive a stopping controller; the next one adopts or stops them. Effect interrupts every fiber
    // on the signal, and only this tells that apart from cancelling a job.
    let stopping = false;

    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => (stopping = true));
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

    const templateOf = (pool: Pool, large: boolean, background = false) =>
      `calder-job-${pool}${large && sandboxed(pool) ? "-large" : background && pool === "default-branch" ? "-background" : ""}`;

    const groupOf = (pool: Pool) => groupId(`calder-${pool}`);

    const cgroupOf = (template: string, id: string) =>
      exec(["systemctl", "show", "-p", "ControlGroup", "--value", unitOf(template, id)]).pipe(
        Effect.map((r) => (r.stdout.trim() === "" ? undefined : join(cgroups, r.stdout.trim()))),
      );

    /** Whether the unit is still alive, and why it died if not. */
    const unitState = (template: string, id: string) =>
      exec(["systemctl", "show", "-p", "ActiveState", "-p", "Result", unitOf(template, id)]).pipe(
        Effect.map((r) => {
          const props = Object.fromEntries(
            r.stdout
              .trim()
              .split("\n")
              .map((l) => l.split("=") as [string, string]),
          );

          return {
            active: props.ActiveState === "active" || props.ActiveState === "activating",
            result: props.Result ?? "",
          };
        }),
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

        const watch = Effect.gen(function* () {
          yield* sample.pipe(Effect.ignore);
          const state = yield* unitState(job.template, job.id);

          if (!state.active) {
            yield* Effect.sleep("1 second");
            const done = yield* Deferred.poll(job.result);

            if (Option.isNone(done)) {
              yield* Deferred.succeed(job.result, {
                _tag: "Died",
                message:
                  state.result === "oom-kill"
                    ? "the worker ran out of memory and was killed"
                    : `the worker exited without a result (${state.result || "unknown"})`,
              });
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

    // Workers the last controller left running: adopt those whose units still run, stop the rest.
    const adoptable = new Map<string, Adopted>();

    const sinks = new Map<
      string,
      { buffer: Array<JobEvent>; target: ((event: JobEvent) => Effect.Effect<void>) | undefined }
    >();

    const settledOf = new Map<string, Deferred.Deferred<void>>();

    const forget = (id: string) =>
      Effect.gen(function* () {
        const job = jobs.get(id);

        if (job !== undefined) yield* Scope.close(job.scope, Exit.void);
        jobs.delete(id);
        adoptable.delete(id);
        sinks.delete(id);
        yield* db(sql`delete from jobs where id = ${id}`);
        const settled = settledOf.get(id);

        if (settled !== undefined) yield* Deferred.succeed(settled, undefined);
      });

    if (config.jobs.mode === "systemd") {
      const rows = yield* db(
        sql<{
          id: string;
          token_hash: string;
          pool: Pool;
          template: string | null;
          spec: string;
          created_at: number;
          said: number | null;
        }>`select * from jobs`,
      );

      for (const row of rows) {
        const spec = JSON.parse(row.spec) as Job;
        const template = row.template ?? templateOf(row.pool, false);
        const state = yield* unitState(template, row.id);

        if (!state.active || spec._tag !== "Step") {
          yield* db(sql`delete from jobs where id = ${row.id}`);
          continue;
        }

        const sink = {
          buffer: [] as Array<JobEvent>,
          target: undefined as ((event: JobEvent) => Effect.Effect<void>) | undefined,
        };

        sinks.set(row.id, sink);
        settledOf.set(row.id, Deferred.makeUnsafe<void>());
        adoptable.set(row.id, { id: row.id, spec, pool: row.pool, startedAt: row.created_at });
        jobs.set(row.id, {
          id: row.id,
          tokenHash: row.token_hash,
          spec,
          pool: row.pool,
          template,
          remote: false,
          persisted: true,
          running: true,
          onEvent: (event) => sink.target?.(event) ?? Effect.sync(() => sink.buffer.push(event)),
          result: Deferred.makeUnsafe<JobResult>(),
          samples: [],
          scope: yield* Scope.make(),
          lease: undefined,
          ...(row.said === null ? {} : { said: row.said }),
        });
      }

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

      if (adoptable.size > 0) yield* Effect.logInfo(`adopted ${adoptable.size} running workers`);
      // A step reattaches within seconds of the restart; a worker no step claims is of no use.
      yield* Effect.forEach(
        [...adoptable.keys()],
        (id) =>
          Effect.gen(function* () {
            if (!adoptable.has(id)) return;
            const job = jobs.get(id);

            if (job !== undefined) yield* stopUnit(job.template, id);
            yield* forget(id);
          }),
        { discard: true },
      ).pipe(Effect.delay("10 minutes"), Effect.forkScoped);
    }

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
          platform !== config.system;

        const persisted =
          options.adoptable === true &&
          !remote &&
          config.jobs.mode === "systemd" &&
          spec._tag === "Step";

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
        };

        const tokenFile = join(jobsDir, `${id}.token`);

        const start = Effect.gen(function* () {
          jobs.set(id, job);
          writeFileSync(tokenFile, token, { mode: 0o640 });
          const gid = groupOf(options.pool);

          if (gid !== undefined && config.jobs.mode === "systemd")
            chownSync(tokenFile, process.getuid!(), gid);

          // The worker fetched its secrets when it started; the journal never holds them.
          if (persisted) {
            yield* db(sql`insert into jobs (id, token_hash, pool, template, spec, created_at)
            values (${id}, ${job.tokenHash}, ${options.pool}, ${job.template}, ${JSON.stringify({ ...spec, secrets: {} })}, ${Date.now()})`);
          }
        });

        const onStart = options.onStart ?? Effect.void;

        // A worker the next controller adopts keeps what its job's scope holds, such as the deploy lease.
        const cleanup = Effect.gen(function* () {
          if (stopping && persisted) return;
          yield* Scope.close(job.scope, Exit.void);
          jobs.delete(id);

          if (existsSync(tokenFile)) rmSync(tokenFile);

          if (persisted) yield* db(sql`delete from jobs where id = ${id}`);
        });

        // A stopping controller leaves every worker to the next one, which adopts what may outlive it and stops
        // the rest: `systemctl stop` needs polkit, which the host switch that stops the controller stops too.
        // An agent that is away hears the order once it is back; a process-mode worker stops with the job's scope.
        const stop = remote
          ? Effect.sync(() =>
              agents.usage().some((a) => a.name === agents.agentOf(id) && a.connected),
            ).pipe(Effect.tap(() => agents.stop(id)))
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

          const unitResult = Effect.map(unitState(job.template, id), (state) => state.result);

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
                if (options.evaluation !== true && agent.platform !== job.spec.run.system)
                  job.spec = { ...job.spec, run: { ...job.spec.run, system: agent.platform } };
              },
              evaluation: options.evaluation === true,
              background: options.background === true,
              ...(options.host === undefined ? {} : { host: options.host }),
              ...(options.build === undefined ? {} : { build: options.build }),
              memory: options.memory ?? null,
              prefer: options.prefer ?? [],
              // The controller evaluates what no agent takes soon, as it did before agents evaluated.
              ...(options.evaluation === true ? { within: evaluatorWait } : {}),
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
                          : job.spec.run.system !== platform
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
                    Deferred.succeed(result, {
                      _tag: "Lost",
                      message:
                        code === -1
                          ? "the agent lost the worker"
                          : code === -2
                            ? options.evaluation === true
                              ? "no agent could evaluate it"
                              : "no agent had a free slot"
                            : `the worker exited with ${code} on the agent without a result`,
                    }),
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
          () => (options.uninterruptible === true ? Effect.uninterruptible(body) : body),
          () => cleanup,
        );

        return { result: value, usage, id };
      });

    const reattach: Jobs["Service"]["reattach"] = (id, onEvent, timeout) =>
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

        for (const event of sink.buffer.splice(0)) yield* onEvent(event);
        sink.target = onEvent;

        const stop = Effect.suspend(() =>
          stopping ? Effect.succeed(true) : stopUnit(job.template, id),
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

        const followed = yield* Effect.scoped(Effect.andThen(timed, follow(job))).pipe(
          Effect.onInterrupt(() => stop),
          Effect.ensuring(Effect.suspend(() => (stopping ? Effect.void : forget(id)))),
        );

        return { ...followed, id };
      });

    return {
      run,
      adopted: () => [...adoptable.values()],
      reattach,
      settled: (id) => {
        const settled = settledOf.get(id);

        return settled === undefined ? Effect.void : Deferred.await(settled);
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
