import { BunSocket } from "@effect/platform-bun";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import * as Build from "./Build.ts";
import * as ControllerProxy from "./ControllerProxy.ts";
import * as Egress from "./controller/Egress.ts";
import * as Exec from "./Exec.ts";
import { groupId } from "./Groups.ts";
import * as HostMemory from "./HostMemory.ts";
import * as MemoryNeed from "./MemoryNeed.ts";
import * as Publish from "./Publish.ts";
import { type AgentOrder, AgentRpcs, compatibility, type Pool, sandboxed } from "./Protocol.ts";
import * as Roots from "./Roots.ts";
import * as Deploy from "./worker/Deploy.ts";

/**
 * How often an agent with a headroom tells the controller its host's memory: a job that waits for room
 * starts within this of the room coming free, and one large job's growth shows within it.
 */
const reportEvery = "5 seconds";

/**
 * How often an agent that deploys a host tells the controller what the host runs and boots, beside its
 * connect: a switch by other means, or a report the controller failed to record, shows within this.
 */
const systemEvery = "1 minute";

/** How often an agent with an admission command asks whether its host admits jobs (`refusal`). */
const admissionEvery = "30 seconds";

/** How often an agent with `--build-min-free` checks free space on `/nix/store` (`buildDiskState`). */
const buildDiskEvery = "30 seconds";

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/** Bytes available to unprivileged users on `path`'s filesystem, or null when it can't be read. */
export const freeDisk = (path = "/nix/store"): number | null => {
  try {
    const stats = statfsSync(path);

    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
};

export interface BuildDiskState {
  readonly refusingBuilds: string | null;
  readonly allowsReservedBuilds: boolean;
}

/**
 * Disk gate state for new Nix builds (`--build-min-free` and optional lower `--reserved-build-min-free`)
 * from one filesystem sample. Unset `minFree` or an unreadable filesystem admits builds as before;
 * `allowsReservedBuilds` is true only when ordinary builds are refused and an explicit lower
 * `reservedMinFree` is still satisfied.
 */
export const buildDiskState = (
  minFree: number | null,
  reservedMinFree: number | null = null,
  path = "/nix/store",
  readFree: (path: string) => number | null = freeDisk,
): BuildDiskState => {
  if (minFree === null || !Number.isSafeInteger(minFree) || minFree <= 0)
    return { refusingBuilds: null, allowsReservedBuilds: false };
  const free = readFree(path);

  if (free === null || !Number.isFinite(free) || free >= minFree)
    return { refusingBuilds: null, allowsReservedBuilds: false };

  const hasReservedFloor =
    reservedMinFree !== null &&
    Number.isSafeInteger(reservedMinFree) &&
    reservedMinFree > 0 &&
    reservedMinFree < minFree;

  const allowsReservedBuilds = hasReservedFloor && free >= reservedMinFree;

  const suffix =
    hasReservedFloor && !allowsReservedBuilds
      ? ` (and ${gib(reservedMinFree)} reserved floor)`
      : "";

  return {
    refusingBuilds: `${gib(Math.max(0, free))} free on ${path}, below the ${gib(minFree)} floor${suffix}`,
    allowsReservedBuilds,
  };
};

const blocked = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ blocked_reasons: Schema.Array(Schema.String) })),
);

/**
 * Why the host admits no job now: the `blocked_reasons` that the admission command's `status` prints as
 * JSON, as builder-control's does, or null. A status that fails, hangs or prints something else admits, and
 * `lease` still holds each job back. On 28 Nov m1 sat below builder-control's disk floor for hours while
 * its agent took jobs that then waited in `lease` without a line, and a merge train with them.
 */
export const refusal = (command: string) =>
  Exec.exec([command, "status"]).pipe(
    Effect.map(({ stdout, exitCode }) => {
      const reasons = exitCode === 0 ? blocked(stdout) : undefined;

      return reasons === undefined ||
        reasons._tag === "None" ||
        reasons.value.blocked_reasons.length === 0
        ? null
        : reasons.value.blocked_reasons.join("; ");
    }),
    // One that hangs admits too, so the agent goes on asking rather than keep an old answer.
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed(null) }),
    Effect.orElseSucceed(() => null),
  );

export interface Options {
  /** The controller's URL. */
  readonly url: string;
  readonly tokenFile: string;
  readonly name: string;
  readonly platform: string;
  readonly slots: number;
  /**
   * A file with the number of jobs to take right now, which the host rewrites as its own load changes.
   * It replaces `slots`; a file that can't be read offers none.
   */
  readonly slotsFile: string | null;
  /** Bytes its jobs may hold together, which the controller fills by each job's expected peak (`work`'s `memory`). */
  readonly memory: number | null;
  /** Bytes a job without a recorded peak reserves (`work`'s `each`). */
  readonly each: number | null;
  /**
   * Bytes of the host's available memory it leaves to the host's other work: it tells the controller,
   * at connect and every `reportEvery`, what is available beyond them and the host's memory pressure,
   * and takes a job beside others only while that has room for it (HostMemory `admits`). Its jobs then
   * run in their pool's uncapped unit (`unitOf`). Null where only `memory` counts.
   */
  readonly headroom: number | null;
  /** With `headroom`, the most its jobs could hold on the host, which the controller places jobs by (`work`'s `reach`). */
  readonly reach: number | null;
  /** Where workers keep their task slots and extracted `.calder/` directories. */
  readonly workspaces: string;
  /** argv that starts this calder, before `worker <job>`. */
  readonly calder: ReadonlyArray<string>;
  /**
   * A command whose `lease` subcommand prints `ready` once the host admits a job and holds that
   * admission until its stdin closes, like a Mac builder's admission wrapper.
   */
  readonly admission: string | null;
  /**
   * Takes the controller's evaluation jobs only, never tasks or setups, and its workers push the
   * derivations they evaluate to this store, the controller's (`calder agent --evaluator <store>`).
   */
  readonly evaluator: string | null;
  /**
   * Takes the controller's evaluation jobs too, of the pools it runs and while their memory fits, and
   * pushes the derivations they evaluate to this store, the controller's (`calder agent
   * --evaluation-store <store>`): a worker in a unit asks the agent to (`push`), so the store's key, which
   * the store URL names, stays with the agent; one it starts itself pushes them on its own.
   */
  readonly evaluationStore: string | null;
  /**
   * Takes only tasks of other systems that may run on this one (PlannedStep `systems`), and of its platform's
   * own only those too large for its other agents.
   */
  readonly portableOnly: boolean;
  /**
   * Starts each job's worker as the host's systemd unit of the job's pool (`unitOf`), which the host
   * sandboxes like the controller's, instead of as a child process, and so takes every pool's jobs. Each
   * job gets a directory here that only its pool's group may enter, with its token, a socket to the
   * controller's worker routes (ControllerProxy) and, for pull requests, one to the egress proxy.
   */
  readonly units: string | null;
  /**
   * Runs pull requests' jobs through this command instead of systemd's units (`Sandbox`), for hosts
   * without systemd. Default-branch jobs stay child processes, as the agent's own user, and such a host
   * takes no other branch's trusted jobs. Needs `units` for the jobs' directories.
   */
  readonly sandbox: string | null;
  /** The pools whose jobs it takes; null takes those the host has a group `calder-<pool>` of, or only trusted ones without `units`. */
  readonly pools: ReadonlyArray<Pool> | null;
  /**
   * Deploys this host (`Deploy.host`): `host` is the name pipelines deploy it under, and `switch` the
   * host's command that switches it (worker/Deploy.ts `Host`). Deploys take no slot, so an agent with
   * none deploys only.
   */
  readonly deploys: { readonly host: string; readonly switch: string } | null;
  /**
   * Builds of its platform it runs at once, beside `slots` (`calder agent --builds`): Nix's daemon builds them,
   * outside the jobs' units, and `publish` puts their outputs in the binary cache. Needs `publish`.
   */
  readonly builds: number;
  /** The bytes its host needs free, past `headroom`, for each build beyond `builds` (`calder agent --extra-builds`). */
  readonly extraBuilds: ReadonlyArray<number>;
  /** Build evaluations it runs at once beside `slots` (`calder agent --evaluations`); with 0 they take slots. */
  readonly evaluations: number;
  /**
   * The host's command that puts store paths, its arguments, into the binary cache and returns once the cache
   * serves them (Publish `outputs`). A build's worker in a unit asks the agent to run it (`serve`'s
   * `publish`), so its credentials stay with the agent; one the agent starts itself runs it.
   */
  readonly publish: string | null;
  /**
   * Minimum free bytes on `/nix/store` to take new Nix builds (`calder agent --build-min-free`): below
   * this the agent skips new builds while running builds, normal jobs, evaluations and deploys go on.
   */
  readonly buildMinFree: number | null;
  /**
   * Lower minimum free bytes on `/nix/store` for controller Nix builds holding a reservation on this
   * host (`calder agent --reserved-build-min-free`), when `buildMinFree` is set higher.
   */
  readonly reservedBuildMinFree: number | null;
}

/**
 * A host's command that runs a sandboxed pool's job where systemd can't, such as on a Mac (`calder agent
 * --sandbox <command>`). `<command> run <pool> <job> <dir> <calder...>` runs `<calder...> worker <job>` as
 * the pool's user in the host's sandbox, with the job's directory `dir`, and exits with the worker's code.
 * `<command> stop <pool> [<job>]` ends everything the pool's user runs, and succeeds for a pool the host
 * has no sandbox for. A stop can't tell one job's processes from another's, so the agent runs one job of a
 * pool at a time, and the pool's next job waits until a stop succeeded.
 */
export interface Sandbox {
  readonly command: string;
  /** argv that starts this calder, before `worker <job>`. */
  readonly calder: ReadonlyArray<string>;
  readonly lock: (pool: Pool) => Semaphore.Semaphore;
  /** Stops the pool's jobs, trying again until the host's stop succeeds. */
  readonly stop: (
    pool: Pool,
    job?: string,
  ) => Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner>;
}

export const sandbox = (command: string, calder: ReadonlyArray<string>): Sandbox => {
  const locks = new Map<Pool, Semaphore.Semaphore>();

  return {
    command,
    calder,
    lock: (pool) => {
      const lock = locks.get(pool) ?? Semaphore.makeUnsafe(1);
      locks.set(pool, lock);

      return lock;
    },
    stop: (pool, job) =>
      Exec.exec([command, "stop", pool, ...(job === undefined ? [] : [job])]).pipe(
        Effect.flatMap((stopped) =>
          stopped.exitCode === 0
            ? Effect.void
            : Effect.fail(
                stopped.stderr.trim() || `${command} stop exited with ${stopped.exitCode}`,
              ),
        ),
        Effect.tapError((error) =>
          Effect.logWarning(`could not stop ${pool}'s jobs, trying again: ${error}`),
        ),
        Effect.retry({
          schedule: Schedule.min([
            Schedule.exponential("100 millis"),
            Schedule.spaced("10 seconds"),
          ]),
        }),
        Effect.orDie,
      ),
  };
};

/**
 * The host's sandbox for an agent's run. What an earlier run left in any sandboxed pool, also one this run
 * doesn't take, is stopped first, and each pool's jobs wait until that succeeded.
 */
export const startSandbox = (command: string, calder: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const host = sandbox(command, calder);

    for (const pool of unitPools.filter(sandboxed)) {
      const lock = host.lock(pool);
      yield* lock.take(1);
      yield* Effect.forkDetach(host.stop(pool).pipe(Effect.ensuring(lock.release(1))));
    }

    return host;
  });

/** The pools an agent takes jobs of (`Options.pools`), or why it can't take any. */
export const poolsOf = (
  options: Pick<Options, "units" | "pools" | "sandbox">,
  hasGroup: (pool: Pool) => boolean = (pool) => groupId(`calder-${pool}`) !== undefined,
): ReadonlyArray<Pool> | string => {
  // Without units every job runs as the agent's user, which only trusted jobs may.
  if (options.units === null) {
    return options.pools === null || options.pools.every((pool) => pool === "trusted")
      ? ["trusted"]
      : "other pools than trusted need --units, where their jobs get their directories and users";
  }

  const pools = options.pools ?? unitPools.filter(hasGroup);

  if (pools.length === 0)
    return "--units needs the host's calder-pr, calder-fork, calder-trusted or calder-default-branch group, or --pools";

  // `sandbox` runs other pools' jobs as the agent's user, the user of the steps with the default branch's
  // secrets, so other branches' trusted code may not run there.
  if (options.sandbox !== null && pools.includes("trusted"))
    return "--sandbox runs trusted jobs as the agent's user, beside the default branch's: take default-branch instead of trusted";

  return pools;
};

/**
 * The host's unit that runs a job of `pool` (`calder agent --units`), like the controller's. An agent that
 * admits jobs by its host's memory (`headroom`) starts the pool's uncapped unit, which a host defines
 * beside the capped one: an older Calder, which agent-follow may still run, starts only the capped one.
 */
export const unitOf = (pool: Pool, job: string, uncapped = false) =>
  `calder-job-${pool}${uncapped ? "-uncapped" : ""}@${job}.service`;

/** A derivation's store path, which an evaluation's worker may ask its agent to push (`push`). */
export const { drvPath } = Publish;

/**
 * Pushes derivations an evaluation's worker got, with their closure, to the controller's `store`, as the
 * agent's user, whose credentials hold the store's key. Only derivations: their closures hold derivations
 * and sources, which are content-addressed, so the store adds them as they are, whoever asks.
 *
 * The copy holds roots of them in `roots` until it exited, since the worker drops its own once it stops,
 * which may be first (Steps.ts `streaming`). It pushes nothing it can't root.
 */
export const push = (store: string, drvs: ReadonlyArray<string>, roots: string) =>
  Effect.gen(function* () {
    const bad = drvs.find((d) => !drvPath.test(d));

    if (bad !== undefined)
      return { ok: false, message: `${JSON.stringify(bad)} isn't a derivation's store path` };

    if (drvs.length === 0) return { ok: true, message: "nothing to push" };
    const started = Date.now();

    const unrooted = yield* Roots.rootDerivations(roots, drvs, { substitute: false }).pipe(
      Effect.andThen(Roots.held(roots)),
      Effect.map((held) => drvs.filter((d) => !held.has(d)).join(" ")),
      Effect.catch((e) => Effect.succeed(e.message)),
    );

    if (unrooted !== "") return { ok: false, message: `the agent could hold no root: ${unrooted}` };

    // Ended within seconds, so the job, which waits for it (ControllerProxy `serve`), ends too.
    const copy = yield* Exec.exec(
      [
        "nix",
        "--extra-experimental-features",
        "nix-command",
        "copy",
        "--derivation",
        "--to",
        store,
        "--",
        ...drvs,
      ],
      { forceKillAfter: "5 seconds" },
    );

    return copy.exitCode === 0
      ? {
          ok: true,
          message: `the agent pushed them in ${Math.round((Date.now() - started) / 1000)} s`,
        }
      : {
          ok: false,
          message:
            copy.stderr.trim().split("\n").slice(-3).join(" ") ||
            `nix copy exited with ${copy.exitCode}`,
        };
  }).pipe(
    Effect.ensuring(Effect.sync(() => rmSync(roots, { recursive: true, force: true }))),
    Effect.catchCause((cause) => Effect.succeed({ ok: false, message: Cause.pretty(cause) })),
  );

/** The pools an agent may have units for; it runs those whose group, `calder-<pool>`, its host has. */
const unitPools: ReadonlyArray<Pool> = ["pr", "fork", "trusted", "default-branch"];

const systemctl = (args: ReadonlyArray<string>) => Exec.exec(["systemctl", ...args]);

/** The directory of the unit's cgroup, once systemd has started the unit and says it. */
const cgroupOf = (unit: string) =>
  systemctl(["show", "-p", "ControlGroup", "--value", unit]).pipe(
    Effect.map((shown) => shown.stdout.trim()),
    Effect.orElseSucceed(() => ""),
    Effect.repeat({ until: (path) => path !== "", schedule: Schedule.spaced("1 second") }),
    Effect.map((path) => join("/sys/fs/cgroup", path)),
  );

/**
 * The host's memory as `now` reads it, with what each job holds that it no longer counts as free (MemoryNeed
 * `taken`), by the jobs' cgroup directories. Read before and after it, and the less of the two: memory a job
 * gave back in between is free already. A job it can't read both times is missing.
 */
export const roomOf = (
  cgroups: ReadonlyMap<string, string>,
  now: () => HostMemory.Live | null,
): HostMemory.Live | null => {
  const before = new Map([...cgroups].map(([job, dir]) => [job, MemoryNeed.taken(dir)]));
  const live = now();

  if (live === null) return null;

  const held = [...cgroups].flatMap(([job, dir]) => {
    const first = before.get(job) ?? null;
    const last = MemoryNeed.taken(dir);

    return first === null || last === null ? [] : [[job, Math.min(first, last)] as const];
  });

  return { ...live, held: Object.fromEntries(held) };
};

/** Sends `signal` to a process group; false once the group is gone. */
const signalGroup = (group: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-group, signal);

    return true;
  } catch {
    return false;
  }
};

/** A process's command line, or "" once it is gone. The Linux VM's agent has no `ps` on its PATH. */
const commandLine = (pid: number) =>
  process.platform === "linux"
    ? Effect.sync(() => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
        } catch {
          return "";
        }
      })
    : Exec.exec(["ps", "-ww", "-o", "command=", "-p", String(pid)]).pipe(
        Effect.map((r) => r.stdout),
        Effect.orElseSucceed(() => ""),
      );

/**
 * Stops the workers an earlier run of the agent left behind, which `dir` lists as a file per job with
 * the worker's pid. Each worker leads its own process group, which launchd leaves running when the
 * agent exits; nothing tracks them any more, and new jobs would get their slots and workspaces. A
 * worker gets time to stop its task before its group is killed.
 */
export const stopLeftovers = (dir: string) =>
  Effect.gen(function* () {
    mkdirSync(dir, { recursive: true });

    for (const job of readdirSync(dir)) {
      const pid = Number(readFileSync(join(dir, job), "utf8"));

      // A process that got the pid since is left alone.
      if ((yield* commandLine(pid)).includes(`worker ${job}`)) {
        yield* Effect.logInfo(`stopping worker ${job}, which an earlier run of this agent started`);

        for (const [signal, ms] of [
          ["SIGTERM", 20_000],
          ["SIGKILL", 5_000],
        ] as const) {
          signalGroup(pid, signal);

          for (let waited = 0; waited < ms && signalGroup(pid, 0); waited += 250)
            yield* Effect.sleep("250 millis");
        }
      }

      rmSync(join(dir, job), { force: true });
    }
  });

/** Records a worker's pid for `stopLeftovers`. Host cleanup may have removed the directory since the agent started. */
export const recordPid = (dir: string, job: string, pid: number) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, job), String(pid));
};

/**
 * Runs a job in its pool's unit of the host (`Options.units`), or through the host's `sandbox`, and
 * returns the worker's exit code. The job's directory under `units`, which only the pool's group (`group`)
 * may enter, holds its token, a socket to the controller's worker routes at `url` (ControllerProxy) and,
 * for a sandboxed pool, one to an egress proxy with the job's allowlist. They and the unit go when the
 * job ends.
 */
export const runInUnit = (
  options: {
    readonly units: string;
    readonly url: string;
    /** The group of a pool's units; tests, whose user can't hand files to `calder-<pool>`, pass their own. */
    readonly group?: (pool: Pool) => number | undefined;
    readonly sandbox?: Sandbox | null;
    /**
     * For an evaluation's worker: pushes the derivations it asks for to the controller's store (`push`),
     * until the signal aborts, holding roots of them in the given directory meanwhile.
     */
    readonly push?:
      | ((
          drvs: ReadonlyArray<string>,
          signal: AbortSignal,
          roots: string,
        ) => Promise<ControllerProxy.Pushed>)
      | null;
    /** Starts the pool's uncapped unit (`unitOf`). */
    readonly uncapped?: boolean;
    /**
     * For a build's worker: publishes the outputs of the derivation it builds (Publish `outputs`), until the
     * signal aborts.
     */
    readonly publish?: ((drv: string, signal: AbortSignal) => Promise<Publish.Published>) | null;
  },
  order: Extract<AgentOrder, { readonly _tag: "Start" }>,
) => {
  const pool = order.pool ?? "trusted";
  const sandbox = options.sandbox ?? null;

  const job = Effect.gen(function* () {
    const group = (options.group ?? ((pool: Pool) => groupId(`calder-${pool}`)))(pool);

    if (group === undefined)
      return yield* Effect.die(
        new Error(`the host has no group calder-${pool} for the job's unit`),
      );
    mkdirSync(options.units, { recursive: true });
    // A sandbox profile matches canonical paths only, such as macOS's /private/var/run for /var/run.
    const dir = join(realpathSync(options.units), order.job);

    const share = (path: string, mode: number) => {
      chownSync(path, process.getuid!(), group);
      chmodSync(path, mode);
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        mkdirSync(dir, { recursive: true });
        share(dir, 0o750);
      }),
      () => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    writeFileSync(join(dir, "token"), order.token, { mode: 0o600 });
    share(join(dir, "token"), 0o640);
    const build = order.build;

    const push = order.evaluation === true ? (options.push ?? null) : null;

    yield* ControllerProxy.serve(join(dir, "controller.sock"), options.url, {
      push: push === null ? null : (drvs, signal) => push(drvs, signal, join(dir, "pushed")),
      publish:
        build === undefined || options.publish === undefined || options.publish === null
          ? null
          : (() => {
              const publish = options.publish;

              return (signal: AbortSignal) => publish(build, signal);
            })(),
    });
    share(join(dir, "controller.sock"), 0o660);

    if (sandboxed(pool)) {
      // A controller from before pools sends no allowlist, and nothing gets out.
      yield* Egress.serve(
        join(dir, "egress.sock"),
        order.egress ?? { allow: [], allowPrivate: [] },
        (message) => void Effect.runFork(Effect.logInfo(`worker ${order.job}: ${message}`)),
      );
      share(join(dir, "egress.sock"), 0o660);
    }

    if (sandbox !== null) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // However the job ends, nothing of it outlives its directory or runs beside the pool's next job.
      const stop = sandbox.stop(pool, order.job);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(sandbox.command, ["run", pool, order.job, dir, ...sandbox.calder], {
              stdin: "ignore",
              stdout: "inherit",
              stderr: "inherit",
              // A cancelled worker gets this long to end its task and tidy its slot, still under the
              // pool's lock, before the host's stop kills whatever is left.
              forceKillAfter: "30 seconds",
            }),
          );

          return yield* handle.exitCode;
        }),
      ).pipe(Effect.ensuring(stop));
    }

    const unit = unitOf(pool, order.job, options.uncapped === true);

    // However the wait ends, the unit doesn't outlive the job's directory: systemctl may lose systemd
    // while the unit runs on.
    const started = yield* systemctl(["start", "--wait", unit]).pipe(
      Effect.ensuring(systemctl(["stop", unit]).pipe(Effect.ignore)),
    );

    if (started.exitCode !== 0)
      yield* Effect.logWarning(`worker ${order.job}: ${started.stderr.trim() || `${unit} failed`}`);

    return started.exitCode;
  });

  return sandbox === null ? job : sandbox.lock(pool).withPermit(Effect.scoped(job));
};

/**
 * `calder agent`: runs workers on this host for the controller's jobs of this platform. Workers outlive
 * a lost connection; the agent reconnects and tells the controller which ones still run. Those an
 * earlier run of the agent left behind it stops before it takes jobs.
 */
export const run = (options: Options) =>
  Effect.gen(function* () {
    const token = readFileSync(options.tokenFile, "utf8").trim();
    const auth = { token, name: options.name };
    const client = yield* RpcClient.make(AgentRpcs);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Workers whose process still runs, with what stops each one.
    const running = new Map<string, Deferred.Deferred<void>>();
    // Their pids, for the agent's next run if this one dies first.
    const pids = join(options.workspaces, ".workers");
    yield* stopLeftovers(pids);

    const offered = () => {
      if (options.slotsFile === null) return options.slots;

      try {
        const slots = Number.parseInt(readFileSync(options.slotsFile, "utf8"), 10);

        return Number.isInteger(slots) && slots > 0 ? slots : 0;
      } catch {
        return 0;
      }
    };

    // Why the host admits no job, while it doesn't: the agent then offers no slots (`refusal`).
    let refusing: string | null = null;
    const offerNow = () => (refusing === null ? offered() : 0);
    let offering = offerNow();

    const builds = options.publish === null ? 0 : options.builds;

    const buildMinFree = builds > 0 ? options.buildMinFree : null;

    const reservedBuildMinFree = options.reservedBuildMinFree;

    let buildDisk: BuildDiskState = { refusingBuilds: null, allowsReservedBuilds: false };

    const buildDiskNow = (): BuildDiskState => ({
      refusingBuilds: buildDisk.refusingBuilds,
      allowsReservedBuilds: refusing === null && buildDisk.allowsReservedBuilds,
    });

    const refreshBuildDisk = () =>
      Effect.gen(function* () {
        if (buildMinFree === null) return;
        const prev = buildDisk;
        const next = buildDiskState(buildMinFree, reservedBuildMinFree);
        buildDisk = next;

        if ((next.refusingBuilds === null) !== (prev.refusingBuilds === null))
          yield* next.refusingBuilds === null
            ? Effect.logInfo("the host takes builds again")
            : Effect.logWarning(
                `the host takes no${next.allowsReservedBuilds ? " ordinary" : ""} builds: ${next.refusingBuilds}`,
              );
        else if (
          next.refusingBuilds !== null &&
          next.allowsReservedBuilds !== prev.allowsReservedBuilds
        )
          yield* next.allowsReservedBuilds
            ? Effect.logInfo("the host takes reserved builds again")
            : Effect.logWarning(`the host takes no reserved builds: ${next.refusingBuilds}`);
      });

    // Whether it admits by its host's memory, as the controller decides it too.
    const headroom = HostMemory.headroomOf(options.headroom);
    /** The cgroup directories of the jobs that run in units, by job. */
    const cgroups = new Map<string, string>();

    const room = () => (headroom === null ? null : roomOf(cgroups, () => HostMemory.now(headroom)));

    // An evaluation's worker in a unit asks the agent to push what it evaluated, since only the agent may
    // read the store's key.
    const store = options.evaluator ?? options.evaluationStore;

    const pushes =
      store === null
        ? null
        : (drvs: ReadonlyArray<string>, signal: AbortSignal, roots: string) =>
            Effect.runPromise(
              push(store, drvs, roots).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ),
              { signal },
            ).catch(() => ({ ok: false, message: "the job ended during the push" }));

    // A build's worker in a unit asks the agent to publish its outputs, since only the agent may use the
    // host's command for it.
    const publishes =
      options.publish === null
        ? null
        : (drv: string, signal: AbortSignal) =>
            Effect.runPromise(
              Publish.outputs(options.publish!, drv).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ),
              { signal },
            ).catch(() => ({ ok: false, message: "the job ended during the publish" }));

    /**
     * Holds an admission slot for the scope. With `giveBack`, a job still waiting once the host refuses
     * dies, and the controller places it again, elsewhere or waiting with the reason. A build stays: one the
     * controller places again builds through Nix's remote builders, which wait for the same admission.
     */
    const admitted = (command: string, giveBack: boolean) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));

        const lease = yield* spawner.spawn(
          ChildProcess.make(command, ["lease"], {
            stdin: Stream.fromEffect(Deferred.await(release)).pipe(Stream.drain),
            stderr: "inherit",
          }),
        );

        const refused = Effect.sync(() => refusing).pipe(
          Effect.repeat({ until: (r) => r !== null, schedule: Schedule.spaced("2 seconds") }),
          Effect.flatMap((r) => Effect.die(new Error(`the host admits no jobs: ${r}`))),
        );

        const ready = yield* lease.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runHead,
          giveBack ? Effect.raceFirst(refused) : (e) => e,
        );

        if (ready._tag === "None" || ready.value !== "ready")
          return yield* Effect.die(new Error("the host refused admission"));
      });

    const exited = (job: string, code: number) =>
      client
        .exited({ ...auth, job, code })
        .pipe(Effect.retry(Schedule.spaced("5 seconds")), Effect.ignore);

    // Units an earlier run of the agent started run on without it: their sockets went with its runtime
    // directory, and new jobs would get their workspaces.
    const host =
      options.sandbox === null ? null : yield* startSandbox(options.sandbox, options.calder);

    if (options.units !== null && host === null) {
      const listed = yield* systemctl([
        "list-units",
        "--plain",
        "--no-legend",
        "--state=active,activating,deactivating",
        ...unitPools.flatMap((pool) => [unitOf(pool, "*"), unitOf(pool, "*", true)]),
      ]);

      const left = listed.stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/)[0] ?? "")
        .filter((unit) => unit.startsWith("calder-job-"));

      if (left.length > 0) {
        yield* Effect.logInfo(
          `stopping ${left.join(" ")}, which an earlier run of this agent started`,
        );
        yield* systemctl(["stop", ...left]);
      }
    }

    const pools = poolsOf(options);

    if (typeof pools === "string") return yield* Effect.die(new Error(pools));

    if (options.units !== null) {
      mkdirSync(options.units, { recursive: true });

      // Only job directories, whatever else the directory holds.
      for (const dir of readdirSync(options.units))
        if (/^[0-9a-f]+$/.test(dir))
          rmSync(join(options.units, dir), { recursive: true, force: true });
    }

    const worker = (
      order: Extract<AgentOrder, { readonly _tag: "Start" }>,
      stop: Deferred.Deferred<void>,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const job = order.job;

          if (order.deploy === true && options.deploys === null)
            return yield* Effect.die(new Error("this agent deploys no host"));

          // A deploy runs Calder's own code, as this agent's user, whom the host lets switch it.
          if (options.admission !== null && order.deploy !== true)
            yield* admitted(options.admission, order.build === undefined);

          if (
            order.deploy !== true &&
            options.units !== null &&
            (host === null || sandboxed(order.pool ?? "trusted"))
          ) {
            if (headroom !== null && host === null) {
              yield* Effect.addFinalizer(() => Effect.sync(() => cgroups.delete(job)));
              yield* cgroupOf(unitOf(order.pool ?? "trusted", job, true)).pipe(
                Effect.tap((dir) => Effect.sync(() => cgroups.set(job, dir))),
                Effect.forkScoped,
              );
            }

            return yield* runInUnit(
              {
                units: options.units,
                url: options.url,
                sandbox: host,
                push: pushes,
                publish: publishes,
                uncapped: headroom !== null,
              },
              order,
            );
          }

          const [command, ...args] = options.calder;
          // Added before the worker, so it runs after the worker's group is gone.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => rmSync(join(pids, job), { force: true })),
          );

          const handle = yield* spawner.spawn(
            ChildProcess.make(command!, [...args, "worker", job], {
              env: {
                CALDER_URL: options.url,
                CALDER_TOKEN: order.token,
                CALDER_WORKSPACES: options.workspaces,
                // Only an evaluation's: a task, as a trusted job here, would get the store's key with it.
                ...(store === null || (options.evaluator === null && order.evaluation !== true)
                  ? {}
                  : { CALDER_EVALUATOR_STORE: store }),
                ...(order.deploy === true && options.deploys !== null
                  ? { CALDER_DEPLOYS: options.deploys.host, CALDER_SWITCH: options.deploys.switch }
                  : {}),
                // Only a build's, which publishes its own outputs as the agent's user.
                ...(order.build === undefined || options.publish === null
                  ? {}
                  : { CALDER_PUBLISH: options.publish }),
              },
              extendEnv: true,
              stdin: "ignore",
              stdout: "inherit",
              stderr: "inherit",
              detached: true,
              forceKillAfter: "10 seconds",
            }),
          );

          recordPid(pids, job, handle.pid);

          return yield* handle.exitCode;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`worker ${order.job} failed to start`, cause).pipe(Effect.as(-1)),
        ),
        Effect.raceFirst(
          Deferred.await(stop).pipe(
            Effect.andThen(Effect.logInfo(`stopped worker ${order.job}`)),
            Effect.as(-1),
          ),
        ),
        Effect.ensuring(Effect.sync(() => running.delete(order.job))),
        Effect.flatMap((code) => exited(order.job, code)),
      );

    const obey = (order: AgentOrder) =>
      Effect.gen(function* () {
        if (order._tag === "Start") {
          yield* Effect.logInfo(`starting worker ${order.job}`);
          const stop = Deferred.makeUnsafe<void>();
          running.set(order.job, stop);
          yield* Effect.forkDetach(worker(order, stop));
        } else {
          const stop = running.get(order.job);

          // The controller holds a slot until it hears the worker is gone, which it may have missed.
          if (stop === undefined) yield* Effect.forkDetach(exited(order.job, -1));
          else yield* Deferred.succeed(stop, undefined);
        }
      });

    if (options.slotsFile !== null || headroom !== null) {
      yield* Effect.gen(function* () {
        if (headroom !== null) yield* refreshBuildDisk();
        const slots = offerNow();

        if (slots === offering && headroom === null) return;
        yield* client.offer({ ...auth, slots, room: room(), refusing, ...buildDiskNow() });
        offering = slots;
      }).pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced(headroom === null ? "10 seconds" : reportEvery)),
        Effect.forkScoped,
      );
    }

    if (buildMinFree !== null && headroom === null) {
      yield* Effect.gen(function* () {
        yield* refreshBuildDisk();
        offering = offerNow();
        yield* client.offer({
          ...auth,
          slots: offering,
          room: room(),
          refusing,
          ...buildDiskNow(),
        });
      }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(buildDiskEvery)), Effect.forkScoped);
    }

    const hostSystem = () =>
      Deploy.reading({ ...Deploy.linksAt(), state: Deploy.stateOf(options.workspaces) });

    // An older controller doesn't know the call, and answers with a defect.
    if (options.deploys !== null)
      yield* Effect.suspend(() => client.system({ ...auth, system: hostSystem() })).pipe(
        Effect.ignoreCause,
        Effect.repeat(Schedule.spaced(systemEvery)),
        Effect.delay(systemEvery),
        Effect.forkScoped,
      );

    // Every round, not only on a change: an offer before the controller took the connection is lost.
    if (options.admission !== null) {
      const command = options.admission;

      yield* Effect.gen(function* () {
        const now = yield* refusal(command);
        const prev = refusing;
        refusing = now;
        offering = offerNow();

        if (now !== prev)
          yield* now === null
            ? Effect.logInfo("the host admits jobs again")
            : Effect.logWarning(`the host admits no jobs: ${now}`);
        yield* client.offer({
          ...auth,
          slots: offering,
          room: room(),
          refusing,
          ...buildDiskNow(),
        });
      }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(admissionEvery)), Effect.forkScoped);
    }

    yield* Effect.logInfo(
      (options.evaluator === null
        ? `agent ${options.name} serving ${options.platform} jobs from ${options.url}${options.units === null ? "" : host === null ? `, each in its pool's unit` : `, pull requests' through ${host.command}`}${options.evaluationStore === null ? "" : `, evaluating and pushing derivations to ${options.evaluationStore}`}`
        : `agent ${options.name} evaluating for ${options.url}, pushing derivations to ${options.evaluator}`) +
        (options.deploys === null
          ? ""
          : `, deploying ${options.deploys.host} with ${options.deploys.switch}`) +
        (builds === 0
          ? ""
          : `, building ${builds} at once${buildMinFree === null ? "" : ` while ${gib(buildMinFree)} is free${reservedBuildMinFree === null ? "" : ` (${gib(reservedBuildMinFree)} for reserved builds)`}`} and publishing with ${options.publish}`),
    );

    return yield* Effect.gen(function* () {
      // Asked before it connects, since a refusal that reaches the controller only by `offer` comes after
      // the backlog that waited for the agent has landed on it.
      if (options.admission !== null) refusing = yield* refusal(options.admission);
      yield* refreshBuildDisk();
      offering = offerNow();

      return yield* client
        .work({
          ...auth,
          platform: options.platform,
          slots: offering,
          running: [...running.keys()],
          build: Build.id,
          compatibility,
          evaluator: options.evaluator !== null,
          evaluates: options.evaluationStore !== null,
          portableOnly: options.portableOnly,
          reachesHosts: true,
          pools,
          deploys: options.deploys?.host ?? null,
          system: options.deploys === null ? null : hostSystem(),
          records: true,
          memory: options.memory,
          each: options.each,
          host: hostname(),
          headroom,
          reach: options.reach,
          room: room(),
          builds,
          extraBuilds: options.extraBuilds,
          evaluations: options.evaluations,
          refusing,
          ...buildDiskNow(),
        })
        .pipe(Stream.runForEach(obey));
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("lost the controller", cause)),
      Effect.andThen(Effect.sleep("5 seconds")),
      Effect.forever,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerWebSocket(`${options.url.replace(/^http/, "ws")}/agent`)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
  );
