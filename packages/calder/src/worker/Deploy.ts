import { Deploy } from "@calder-ci/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import {
  type ApplyJob,
  type HostSystem,
  type JobResult,
  type Probes,
  realiseWithin,
} from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Job } from "./Client.ts";

/** The host an agent deploys (`calder agent --deploys <host> --switch <command>`), and how. */
export interface Host {
  readonly name: string;
  /**
   * `<switch> <system>` makes the host run `system` and exits 0, or 4 when it does but some units failed,
   * as NixOS's switch-to-configuration does. It must finish the switch even when the worker that ran it
   * goes away, such as by starting a unit that does it, since the switch may restart what runs the worker.
   */
  readonly switch: string;
  /** The system the host runs, or "" when it runs none. */
  readonly running: () => string;
  /**
   * The system the host's system profile names, which it boots: a host runs a system only while both
   * name it, or a reboot undoes the deploy.
   */
  readonly profile: () => string;
  /** Where the agent keeps the root of the system it deploys and the last fence it deployed with. */
  readonly state: string;
  /** Makes `system` valid in this host's store, from the binary cache, with a garbage collector root at `root`. */
  readonly realise: (system: string, root: string) => Effect.Effect<void, string, Exec.Spawner>;
  readonly active: (unit: string) => Effect.Effect<boolean, never, Exec.Spawner>;
  /** Whether `url` answers with a 2xx status. */
  readonly answers: (url: string) => Effect.Effect<boolean>;
  /**
   * Whether the controller answers this host, which a switch may cut it off from: its /health, not a job
   * call, since a controller that restarted meanwhile no longer knows the job though the host reaches it.
   */
  readonly reaches: Effect.Effect<boolean>;
}

/** The host the agent that started this worker deploys, from what it handed the worker, or why there is none. */
export const thisHost = (env: NodeJS.ProcessEnv = process.env): Host | string => {
  const name = env.CALDER_DEPLOYS;
  const command = env.CALDER_SWITCH;
  const workspaces = env.CALDER_WORKSPACES;
  const controller = env.CALDER_URL;

  if (
    name === undefined ||
    command === undefined ||
    workspaces === undefined ||
    controller === undefined
  )
    return "only an agent that deploys a host (calder agent --deploys --switch) runs host deploys";

  const answers = (url: string) =>
    Effect.tryPromise(() => fetch(url, { signal: AbortSignal.timeout(10_000) })).pipe(
      Effect.map((response) => response.ok),
      Effect.orElseSucceed(() => false),
    );

  return {
    name,
    switch: command,
    ...linksAt(),
    state: stateOf(workspaces),
    realise: (system, root) =>
      Exec.exec(["nix-store", "--realise", system, "--add-root", root]).pipe(
        Effect.mapError((e) => e.message),
        Effect.timeoutOrElse({
          duration: realiseWithin,
          orElse: () =>
            Effect.fail(
              `nix-store --realise didn't finish within ${Duration.format(realiseWithin)}`,
            ),
        }),
        Effect.flatMap((r) =>
          r.exitCode === 0
            ? Effect.void
            : Effect.fail(
                r.stderr.trim().split("\n").slice(-3).join("\n") || `exit code ${r.exitCode}`,
              ),
        ),
      ),
    active: (unit) =>
      Exec.exec(["systemctl", "is-active", "--quiet", unit]).pipe(
        Effect.map((r) => r.exitCode === 0),
        Effect.orElseSucceed(() => false),
      ),
    answers,
    reaches: answers(`${controller.replace(/\/$/, "")}/health`),
  };
};

const storePath = /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/;

/** Where a link leads, or "" when it leads nowhere. */
const resolved = (link: string) => {
  try {
    return realpathSync(link);
  } catch {
    return "";
  }
};

/** Where the agent with `workspaces` keeps its host's record of deploys (`Host.state`). */
export const stateOf = (workspaces: string) => join(workspaces, ".deploys");

/** The system a host runs and the one it boots, which NixOS and nix-darwin both link at these paths. */
export const linksAt = (
  running = "/run/current-system",
  profile = "/nix/var/nix/profiles/system",
) => ({ running: () => resolved(running), profile: () => resolved(profile) });

/**
 * What the host runs and boots, with its record of its deploys' switches: whether one is under way
 * (`pending`), and the jobs whose workers ended last, oldest first (`settled`), which must name the newest
 * switch for a reading of the host to say more than that switch's own outcome (Hosts `driftSince`). Null
 * where the host has no system.
 */
export const reading = (on: Pick<Host, "running" | "profile" | "state">): HostSystem | null => {
  const record = recordOf(on.state);
  const running = on.running();
  const profile = on.profile();

  return running === "" || profile === "" ? null : { running, profile, ...record };
};

const contents = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** More jobs than ever end after the newest switch's, since only workers the controller couldn't stop do. */
const settledKept = 16;

const recordOf = (state: string) => {
  const pending = contents(join(state, "pending"));
  const settled = lastLines(join(state, "settled"), settledKept);

  return { pending: switchUnderWay(pending, settled), settled };
};

/** The file's last `count` lines, from a tail that holds them: workers only ever append to it. */
const lastLines = (path: string, count: number): ReadonlyArray<string> => {
  try {
    const file = openSync(path, "r");

    try {
      const size = fstatSync(file).size;
      const tail = Buffer.alloc(Math.min(size, count * 64));
      readSync(file, tail, 0, tail.length, size - tail.length);
      const lines = tail.toString("utf8").split("\n");

      return lines
        .slice(tail.length < size ? 1 : 0)
        .filter((line) => line !== "")
        .slice(-count);
    } finally {
      closeSync(file);
    }
  } catch {
    return [];
  }
};

/** A pending record whose job ended only says where to go back to; one that names no job counts as under way. */
const switchUnderWay = (pending: string | undefined, settled: ReadonlyArray<string>) => {
  const job = pending?.split("\n")[2];

  return pending !== undefined && (job === undefined || !settled.includes(job));
};

/** Units a switch says it left failed: switch-to-configuration's `warning: the following units failed: a, b`. */
export const failedUnits = (line: string): ReadonlyArray<string> => {
  const match = /the following units failed: (.+)$/.exec(line.trim());

  return match === null ? [] : match[1]!.split(/,\s*/).filter((unit) => unit !== "");
};

/**
 * What of `probes` still fails once they all passed or `withinMs` ran out: each unit that isn't active and
 * each URL that doesn't answer 2xx, asked again every 2 seconds. After a switch the controller must answer
 * too (`reaches`), as deploy-rs required SSH to: a switch that cuts the host off from the controller goes back.
 */
export const probe = (
  host: Host,
  probes: Probes,
  reaches: Effect.Effect<boolean> = Effect.succeed(true),
) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + probes.withinMs;

    while (true) {
      const units = yield* Effect.filter(probes.units, (unit) =>
        Effect.map(host.active(unit), (active) => !active),
      );

      const urls = yield* Effect.filter(probes.urls, (url) =>
        Effect.map(host.answers(url), (answers) => !answers),
      );

      const failing = [
        ...units.map((unit) => `${unit} isn't active`),
        ...urls.map((url) => `${url} doesn't answer 2xx`),
        ...((yield* reaches.pipe(
          // Up to 10 seconds a try, and no longer than the probes have left.
          Effect.timeout(
            Math.max(1_000, Math.min(10_000, deadline - (yield* Clock.currentTimeMillis))),
          ),
          Effect.orElseSucceed(() => false),
        ))
          ? []
          : ["the controller doesn't answer"]),
      ];

      const left = deadline - (yield* Clock.currentTimeMillis);

      if (failing.length === 0 || left <= 0) return failing;
      yield* Effect.sleep(Math.min(2_000, left));
    }
  });

/**
 * Makes the host this worker's agent deploys run `spec.system`: realises it with a root, switches, and runs
 * the probes. When the switch exits with anything but 0 or 4, or a probe still fails at its deadline, the
 * host goes back to the system it ran. The host refuses a fence older than the newest it deployed with and
 * takes the same one again, so an apply of the same generation runs again; a trial leaves that record as
 * it was. Once it ended, whatever came of it, it adds its job to the host's list of jobs that did, so a
 * worker that ends after the one that replaced it doesn't take that one's place. The
 * controller pinned the system in the binary cache before it promoted it.
 */
export const apply = (spec: ApplyJob, on: Host | string = thisHost()) =>
  Effect.gen(function* () {
    const self = yield* Job;
    const log = (text: string) => self.log("calder", text);
    const died = (message: string) => ({ _tag: "Died", message }) satisfies JobResult;

    if (typeof on === "string") return died(on);

    if (on.name !== spec.host) return died(`this agent deploys ${on.name}, not ${spec.host}`);

    if (!storePath.test(spec.system))
      return died(`${spec.system} is not a store path, so ${spec.host} can't run it`);

    // The host's own record of the newest fence it deployed with refuses a holder the controller replaced.
    mkdirSync(on.state, { recursive: true });
    const fenceFile = join(on.state, "fence");

    // Read again before each switch: a newer deploy may record its fence while this worker runs on past its
    // apply's timeout, and the host's switch doesn't check it.
    const newerFence = () => {
      try {
        const recorded = Number(readFileSync(fenceFile, "utf8"));

        // Only a fence some deploy wrote: a record that holds `Infinity` would refuse every one for good.
        return Number.isFinite(recorded) && recorded > spec.fence ? recorded : undefined;
      } catch {
        return undefined;
      }
    };

    const already = newerFence();

    if (already !== undefined)
      return died(`${spec.host} deployed with fence ${already} already, newer than ${spec.fence}`);

    // A trial leaves the record alone, so it never refuses what the host should run next.
    if (spec.trial === null) writeFileSync(fenceFile, String(spec.fence));
    else yield* log(`a trial of ${spec.system} under ${spec.host}'s fence ${spec.fence}`);

    // An earlier attempt at a deploy that didn't end, such as one whose agent restarted in its switch, left
    // the system the host ran before it: going back goes there, whatever the host runs now.
    const pendingFile = join(on.state, "pending");

    // A record counts only while the host runs one of its two systems: after a deploy by other means it
    // says nothing about what the host ran.
    const pending = (() => {
      try {
        const [system, previous] = readFileSync(pendingFile, "utf8").split("\n");
        const runs = on.running();

        return storePath.test(previous ?? "") && (runs === system || runs === previous)
          ? { system, previous: previous! }
          : undefined;
      } catch {
        return undefined;
      }
    })();

    const previous = pending?.previous ?? on.running();
    const settled = Effect.sync(() => rmSync(pendingFile, { force: true }));

    if (pending !== undefined)
      yield* log(
        `an earlier deploy of ${pending.system} didn't end; going back goes to ${previous}`,
      );

    const passed = (failed: ReadonlyArray<string>) =>
      ({
        _tag: "Passed",
        value: Values.encode(
          Deploy.Deployed.make({
            host: spec.host,
            previous,
            current: spec.system,
            healthy: true,
            failedUnits: [...failed],
          }),
        ),
        outputs: {},
        key: null,
      }) satisfies JobResult;

    const failed = (reason: string, rolledBack: boolean) => {
      const failure = Deploy.DeployFailed.make({
        host: spec.host,
        previous,
        current: on.running(),
        reason,
        rolledBack,
      });

      return {
        _tag: "Failed",
        error: Values.encode(failure),
        tag: failure._tag,
        message: failure.message,
        key: null,
        outputs: {},
      } satisfies JobResult;
    };

    const probed = Effect.gen(function* () {
      if (spec.probes.units.length + spec.probes.urls.length === 0) return [];
      yield* log(
        `probing ${[...spec.probes.units, ...spec.probes.urls].join(", ")} for up to ${Math.round(spec.probes.withinMs / 1000)} s`,
      );

      return yield* probe(on, spec.probes);
    });

    if (pending === undefined && previous === spec.system && on.profile() === spec.system) {
      yield* log(`${spec.host} already runs ${spec.system}`);
      yield* settled;
      const failing = yield* probed;

      return failing.length === 0 ? passed([]) : failed(failing.join("; "), false);
    }

    const root = join(on.state, "system");
    yield* log(`realising ${spec.system}`);
    const realised = yield* Effect.exit(on.realise(spec.system, root));

    if (Exit.isFailure(realised))
      return died(
        `${spec.system} couldn't be realised from the binary cache: ${Cause.squash(realised.cause)}`,
      );

    /** Runs the host's switch to `system`: its exit code and the units it says it left failed. */
    const switchTo = (system: string) =>
      Effect.gen(function* () {
        const units: Array<string> = [];
        yield* log(`$ ${on.switch} ${system}`);

        const code = yield* Exec.stream([on.switch, system], {}, (stream, line) =>
          Effect.sync(() => units.push(...failedUnits(line))).pipe(
            Effect.andThen(self.log(stream, line)),
          ),
        ).pipe(
          Effect.catch((error) =>
            log(`${on.switch} didn't run: ${error.message}`).pipe(Effect.as(-1)),
          ),
        );

        return { code, units, runs: on.running() === system && on.profile() === system };
      });

    const back = (reason: string) =>
      Effect.gen(function* () {
        if (previous === "") return failed(`${reason}; ${spec.host} ran no system before`, false);

        // A switch that failed before the host left its system, such as one whose switch daemon never
        // took the request, leaves nothing to undo.
        if (on.running() === previous && on.profile() === previous) {
          yield* settled;

          return failed(reason, false);
        }

        const newer = newerFence();

        if (newer !== undefined)
          return failed(
            `${reason}; a newer deploy of ${spec.host} (fence ${newer}) took it since, so it doesn't go back`,
            false,
          );
        yield* log(`${reason}; ${spec.host} goes back to ${previous}`);
        const undone = yield* switchTo(previous);

        // Unless the host is back, the record stays, so the next deploy goes back there too.
        if (!undone.runs || (undone.code !== 0 && undone.code !== 4))
          return failed(`${reason}; going back exited with ${undone.code}`, false);
        yield* settled;

        return failed(reason, true);
      });

    yield* log(`${spec.host} runs ${on.running()}; switching to ${spec.system}`);

    // The system to go back to keeps a root while the record names it, so no collection takes it.
    if (previous !== "") {
      const rooted = yield* Effect.exit(on.realise(previous, join(on.state, "previous")));

      if (Exit.isFailure(rooted))
        return died(
          `${previous}, the system to go back to, couldn't be rooted: ${Cause.squash(rooted.cause)}`,
        );
    }

    const newer = newerFence();

    if (newer !== undefined)
      return died(
        `a newer deploy of ${spec.host} (fence ${newer}) took it since, so it doesn't switch`,
      );
    writeFileSync(pendingFile, `${spec.system}\n${previous}\n${self.id}`);
    const switched = yield* switchTo(spec.system);

    if (switched.code !== 0 && switched.code !== 4)
      return yield* back(`the switch exited with ${switched.code}`);

    if (!switched.runs)
      return yield* back(
        `the switch exited with ${switched.code}, but ${spec.host} runs ${on.running()} and its profile names ${on.profile()}`,
      );

    if (switched.units.length > 0)
      yield* log(
        `the switch left ${switched.units.join(", ")} failed; only the probes decide whether the deploy stands`,
      );

    yield* log(
      `probing ${[...spec.probes.units, ...spec.probes.urls, "the controller"].join(", ")} for up to ${Math.round(spec.probes.withinMs / 1000)} s`,
    );
    const failing = yield* probe(on, spec.probes, on.reaches);

    if (failing.length > 0) return yield* back(failing.join("; "));
    yield* settled;
    yield* log(`${spec.host} runs ${spec.system}`);

    return passed(switched.units.filter((unit) => !spec.probes.units.includes(unit)));
  }).pipe(
    Effect.tap(() =>
      Effect.gen(function* () {
        if (typeof on === "string" || on.name !== spec.host) return;
        const self = yield* Job;

        try {
          mkdirSync(on.state, { recursive: true });
          appendFileSync(join(on.state, "settled"), `${self.id}\n`);
        } catch (error) {
          yield* self.log(
            "calder",
            `couldn't record that this switch ended (${String(error)}); the controller goes by its outcome`,
          );
        }
      }),
    ),
  );
