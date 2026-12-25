import type { Domain } from "@calder-ci/api";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import {
  type ApplyJob,
  type HostSystem,
  type JobEvent,
  type JobResult,
  type Probes,
  realiseWithin,
} from "#/Protocol.ts";
import { Cache, pinName } from "./Cache.ts";
import { Config } from "./Config.ts";
import * as Counters from "./Counters.ts";
import { agentWent, Jobs, neverStarted } from "./Jobs.ts";
import { staleAfter } from "./Leases.ts";
import { Live } from "./Live.ts";
import * as Rows from "./Rows.ts";
import * as StepLog from "./StepLog.ts";
import { Telemetry } from "./Telemetry.ts";
import * as Values from "#/Values.ts";

/** What a host's deploying agent reported: null `system` when it sent none. */
export interface Report {
  readonly host: string;
  readonly agent: string;
  readonly system: HostSystem | null;
  readonly reportedAt: number;
}

/** A host's last report as `host_states` keeps it. */
export interface Kept extends Report {
  /**
   * When its agent last said it runs and boots its newest generation's system with no switch under way, by
   * the controller's clock, or null before any such report.
   */
  readonly desiredAt: number | null;
}

/**
 * Records what `agent`, the one that deploys `host`, reported (Agents orders its reports). `desired_at` moves
 * only with a reading taken after the host's newest switch (`tookAfter`) of it on its newest generation's
 * system, whatever it ran in between.
 */
export const report = (state: Report) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { host, agent, system, reportedAt } = state;
    const pending = system?.pending === undefined ? null : system.pending ? 1 : 0;
    const settled = system?.settled === undefined ? null : JSON.stringify(system.settled);

    const [newest] = yield* sql<{ job: string; records: number }>`select job, records
      from host_applies where host = ${host} order by id desc limit 1`;

    const [wanted] = yield* sql<{ system: string }>`select system from host_generations
      where host = ${host} order by generation desc limit 1`;

    const desired =
      tookAfter(system, newest && { job: newest.job, records: newest.records === 1 }) &&
      system.running === wanted?.system &&
      system.profile === wanted.system;

    yield* sql`insert into host_states (host, running, profile, pending, settled, agent, reported_at, desired_at)
      values (${host}, ${system?.running ?? null}, ${system?.profile ?? null}, ${pending}, ${settled}, ${agent},
        ${reportedAt}, ${desired ? reportedAt : null})
      on conflict (host) do update set running = excluded.running, profile = excluded.profile,
        pending = excluded.pending, settled = excluded.settled, agent = excluded.agent,
        reported_at = excluded.reported_at,
        desired_at = coalesce(excluded.desired_at,
          case when excluded.agent = host_states.agent then host_states.desired_at end)`;
  });

/** A host's newest promotion: what it should run. */
export interface Desired {
  readonly host: string;
  readonly generation: number;
  readonly system: string;
  readonly probes: Probes;
  readonly run: string;
  /** The run's number. */
  readonly number: number;
  readonly step: string;
  readonly at: number;
  /**
   * Since when the host hadn't run what it should as this generation was promoted (`driftSince` of the one
   * before), or null when it ran it then, or for a promotion from before 0045, which stored none.
   */
  readonly driftBefore: number | null;
}

interface GenerationRow {
  host: string;
  generation: number;
  system: string;
  probes: string;
  run_id: string;
  run: number;
  step: string;
  created_at: number;
  drift_before: number | null;
}

const desiredOf = (row: GenerationRow): Desired => ({
  host: row.host,
  generation: row.generation,
  system: row.system,
  probes: JSON.parse(row.probes) as Probes,
  run: row.run_id,
  number: row.run,
  step: row.step,
  at: row.created_at,
  driftBefore: row.drift_before,
});

/** Each host's newest promotion. */
export const desired = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<GenerationRow>`select host, generation, system, probes, run_id, run, step,
    created_at, drift_before from host_generations g
    where generation = (select max(generation) from host_generations where host = g.host)`;

  return rows.map(desiredOf);
});

/** A step's promotion that no retry of the step replaced, as its host and generation. */
export const promotionOf = (run: string, step: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{
      host: string;
      generation: number;
    }>`select host, generation from host_generations where run_id = ${run} and step = ${step}
      and retired = 0 order by generation desc limit 1`;

    return row;
  });

/** A switch a host's reconciler started, as `host_applies` keeps it. */
export interface Switch {
  readonly id: number;
  /** The Apply job that ran it, which the host records once it ended (Deploy `reading`). */
  readonly job: string;
  /** Whether the agent that took it reported the host's record of switches, so its worker writes it. */
  readonly records: boolean;
  readonly kind: Domain.HostApply["kind"];
  readonly generation: number;
  readonly system: string;
  readonly status: Domain.HostApply["status"];
  readonly reason: string;
  readonly run: string | null;
  readonly step: string | null;
  readonly result: JobResult | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** For a trial, since when its host hadn't run what it should as the trial was placed (`driftSince`). */
  readonly driftBefore: number | null;
  /**
   * The generation `driftBefore` describes, the host's newest as the trial was placed, or 0 before any; null
   * on a row from before 0044 kept it.
   */
  readonly driftFor: number | null;
  /** Whether it died because its agent went (Jobs `agentWent`), rather than on the host. */
  readonly agentWent: boolean;
}

interface SwitchRow {
  id: number;
  job: string;
  records: number;
  kind: Domain.HostApply["kind"];
  generation: number;
  system: string;
  status: Domain.HostApply["status"];
  reason: string;
  run_id: string | null;
  step: string | null;
  result: string | null;
  started_at: number;
  ended_at: number | null;
  drift_before: number | null;
  drift_for: number | null;
  agent_went: number;
}

const switchOf = (row: SwitchRow): Switch => ({
  id: row.id,
  job: row.job,
  records: row.records === 1,
  kind: row.kind,
  generation: row.generation,
  system: row.system,
  status: row.status,
  reason: row.reason,
  run: row.run_id,
  step: row.step,
  result: row.result === null ? null : (JSON.parse(row.result) as JobResult),
  startedAt: row.started_at,
  endedAt: row.ended_at,
  driftBefore: row.drift_before,
  driftFor: row.drift_for,
  agentWent: row.agent_went === 1,
});

/**
 * A host's newest switches, newest first, and every apply of its newest generation however many trials came
 * since: what its reconciler does next, and whether that generation failed, which no newer switch ages out.
 */
export const switches = (host: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows =
      yield* sql<SwitchRow>`select id, job, records, kind, generation, system, status, reason, run_id, step,
      result, started_at, ended_at, drift_before, drift_for, agent_went from host_applies where host = ${host}
        and (id >= coalesce((select min(id) from (select id from host_applies where host = ${host}
            order by id desc limit 50)), 0)
          or (kind = 'apply' and generation = (select max(generation) from host_generations where host = ${host})))
      order by id desc`;

    return rows.map(switchOf);
  });

/** Every apply of one generation of a host, newest first. */
const appliesOf = (host: string, generation: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows =
      yield* sql<SwitchRow>`select id, job, records, kind, generation, system, status, reason, run_id, step,
      result, started_at, ended_at, drift_before, drift_for, agent_went from host_applies where host = ${host} and kind = 'apply'
        and generation = ${generation} order by id desc`;

    return rows.map(switchOf);
  });

// By their fields: in a process that never made a Deployed, as the controller, Effect decodes one into a
// plain object, which no `instanceof` matches.
const isDeployed = Schema.is(Schema.TaggedStruct("Deployed", { current: Schema.String }));

const isDeployFailed = Schema.is(
  Schema.TaggedStruct("DeployFailed", { current: Schema.String, rolledBack: Schema.Boolean }),
);

const leftOn = (result: JobResult | null) => {
  if (result?._tag === "Passed") {
    const value = Values.decode(result.value);

    return isDeployed(value) ? { running: value.current, profile: value.current } : null;
  }

  if (result?._tag !== "Failed") return null;
  const error = Values.decode(result.error);

  return isDeployFailed(error)
    ? { running: error.current, profile: error.rolledBack ? error.current : null }
    : null;
};

/**
 * Whether the agent took `reading` after `newest`, the host's newest switch, ended, with none under way: the
 * host's record names its job among the last that ended, or names none while an agent that keeps no record
 * took it, as the deploy that installed this one (Deploy `reading`). No clock orders a reading against a
 * switch: one from before it, however late it arrives, names an older job.
 */
const tookAfter = (
  reading: HostSystem | null,
  newest: Pick<Switch, "job" | "records"> | undefined,
): reading is HostSystem => {
  const settled = reading?.settled ?? [];

  return (
    reading?.pending === false &&
    (newest === undefined ||
      settled.includes(newest.job) ||
      (settled.length === 0 && !newest.records))
  );
};

const leftOnSystem = (s: Switch | undefined, system: string) => {
  const left = leftOn(s?.result ?? null);

  return left?.running === system && left.profile === system;
};

/**
 * How many of the newest switches are a drill's departure still under way: trials that didn't leave the host
 * on what it should run, and the apply that brings it back after them while it runs. None once its
 * generation failed there, since its reconciler then brings nothing back (`next`).
 */
const excursion = (newest: ReadonlyArray<Switch>, want: Desired) => {
  if (
    newest.some(
      (s) => s.kind === "apply" && s.generation === want.generation && s.status === "failed",
    )
  )
    return 0;
  const away = (s: Switch | undefined) => s?.kind === "trial" && !leftOnSystem(s, want.system);
  let i = newest[0]?.kind === "apply" && newest[0].status === "applying" && away(newest[1]) ? 1 : 0;

  while (away(newest[i])) i++;

  return i;
};

/**
 * What a trial stored of its host's drift as it was placed, while that describes `want`: undefined once a
 * newer generation was promoted, which the host never ran, and for a trial from before 0044, which stored none.
 */
const storedFor = (s: Switch, want: Desired) =>
  s.driftFor === want.generation ? s.driftBefore : undefined;

/**
 * Since when a host hasn't run what it should, or null while it does or should run nothing. What it runs is
 * its agent's reading if the agent took it after the host's newest switch ended (`tookAfter`). Otherwise the
 * newest switch that ended says it by its own outcome, and one whose worker died says nothing, so the host
 * counts as drifting until its reconciler's next attempt.
 * A drill's trial leaves on purpose and its reconciler brings the host back after it: while that lasts, the
 * host stands as Calder found it when the drill's first trial was placed (`driftBefore`), since no reading
 * during the drill says what it ran before, until a newer promotion makes that say nothing of now. Once
 * bringing it back failed, or its generation failed there so nothing brings it back, it left at that trial,
 * or earlier if it already drifted then.
 * Drift starts when the host last ran what it should, as far as Calder knows: the latest of the promotion,
 * the end of the newest switch that left it there, the start of the switch after that one, and the agent's
 * last report of it there (`desiredAt`), so moving between two wrong systems keeps the start. A promotion
 * counts only if the host ran what it should until then: one that found it behind keeps when that began
 * (`driftBefore`), so promotions that come faster than the host applies them don't restart its drift.
 */
export const driftSince = (
  want: Desired | undefined,
  newest: ReadonlyArray<Switch>,
  kept: Kept | undefined,
): number | null => {
  if (want === undefined) return null;
  const away = excursion(newest, want);
  const drill = newest[away - 1];

  // What this controller would have stored for a trial placed before 0044, with the agents of then, which keep
  // no record: what the switches before its drill say.
  const before =
    drill === undefined
      ? undefined
      : drill.driftFor === null
        ? driftSince(want, newest.slice(away), undefined)
        : storedFor(drill, want);

  if (before !== undefined) return before;
  const reading = kept?.system ?? null;

  const left = tookAfter(reading, newest[0])
    ? reading
    : leftOn(newest.find((s) => s.status !== "applying")?.result ?? null);

  if (left?.running === want.system && left.profile === want.system) return null;
  const there = newest.findIndex((s) => s.status !== "applying" && leftOnSystem(s, want.system));
  const departed = there > 0 ? newest[there - 1]! : undefined;

  // What says the host ran this system before it was promoted says nothing of now: until the promotion,
  // `driftBefore` says how it stood.
  const ran = [
    newest[there]?.endedAt ?? 0,
    departed === undefined ? 0 : (storedFor(departed, want) ?? departed.startedAt),
    kept?.desiredAt ?? 0,
  ].filter((at) => at > want.at);

  return Math.max(want.driftBefore ?? want.at, ...ran);
};

/**
 * Every host in `deploys` (Config `agents.deploys`), with its agent's connection as `agents` (Agents `usage`)
 * says, what it should run (`wants`), since when it doesn't, and the last switch its reconciler started.
 */
export const view = (
  deploys: Readonly<Record<string, { readonly agent: string }>>,
  reports: ReadonlyArray<Kept>,
  agents: ReadonlyArray<{
    readonly name: string;
    readonly connected: boolean;
    readonly leftAt: number | null;
  }>,
  newest: ReadonlyMap<string, ReadonlyArray<Switch>> = new Map(),
  wants: ReadonlyArray<Desired> = [],
): ReadonlyArray<Domain.HostState> => {
  const reported = new Map(reports.map((r) => [r.host, r]));

  return Object.entries(deploys)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([host, { agent }]) => {
      // A report from the agent that deployed the host before the config named another says nothing of now.
      const state = reported.get(host)?.agent === agent ? reported.get(host) : undefined;
      const usage = agents.find((a) => a.name === agent);
      const want = wants.find((d) => d.host === host);
      const recent = newest.get(host) ?? [];
      const last = recent[0];

      return {
        host,
        agent,
        connected: usage?.connected ?? false,
        leftAt: usage?.leftAt ?? null,
        running: state?.system?.running ?? null,
        profile: state?.system?.profile ?? null,
        reportedAt: state?.reportedAt ?? null,
        apply:
          last === undefined
            ? null
            : {
                kind: last.kind,
                system: last.system,
                generation: last.generation,
                status: last.status,
                reason: last.reason,
                run: last.run,
                step: last.step,
                startedAt: last.startedAt,
                endedAt: last.endedAt,
              },
        desired:
          want === undefined
            ? null
            : {
                generation: want.generation,
                system: want.system,
                run: want.run,
                step: want.step,
                at: want.at,
              },
        driftSince: driftSince(want, recent, state),
      };
    });
};

/** Every host's last report, by host. */
export const list = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    host: string;
    running: string | null;
    profile: string | null;
    pending: number | null;
    settled: string | null;
    agent: string;
    reported_at: number;
    desired_at: number | null;
  }>`select host, running, profile, pending, settled, agent, reported_at, desired_at from host_states
    order by host`;

  return rows.map((r): Kept => ({
    host: r.host,
    agent: r.agent,
    system:
      r.running === null || r.profile === null
        ? null
        : {
            running: r.running,
            profile: r.profile,
            ...(r.pending === null
              ? {}
              : { pending: r.pending === 1, settled: JSON.parse(r.settled ?? "[]") }),
          },
    reportedAt: r.reported_at,
    desiredAt: r.desired_at,
  }));
});

/** A promotion a run's step asks for (`Deploy.promote`, `Deploy.host`). */
export interface Promotion {
  readonly host: string;
  readonly system: string;
  readonly probes: Probes;
  readonly project: string;
  readonly run: { readonly id: string; readonly number: number; readonly revision: string };
  readonly step: string;
  /**
   * Why the run no longer deploys what it was for, such as its branch having moved on, or undefined. One
   * that fails or takes longer than `staleAfter` counts as current, as a lease's does.
   */
  readonly stale: Effect.Effect<string | undefined>;
  /** As a lease's (Leases `Holder`). */
  readonly unsure?: Effect.Effect<string | undefined>;
  readonly begin?: Effect.Effect<string | undefined>;
  /**
   * Keeps a system in the binary cache as the host's, or says why the host couldn't fetch it, which
   * promotes nothing: the step's, and the host's newest again when the branch moved on meanwhile. Runs only
   * for a promotion the step doesn't have yet, as `stale` does.
   */
  readonly pin: (system: string) => Effect.Effect<string | undefined>;
  /** Completes once the run no longer wants the promotion, as when it is cancelled. */
  readonly stop: Effect.Effect<void>;
}

export type Promoted =
  /** The host's generation the step promoted, now or before a restart. */
  | { readonly _tag: "Promoted"; readonly generation: number }
  /** The run deploys nothing: a newer run promoted the same step of the host, or its branch moved on. */
  | { readonly _tag: "Skipped"; readonly reason: string }
  /** The pin failed, so the host couldn't fetch the system: `reason`. */
  | { readonly _tag: "Unpinned"; readonly reason: string }
  /** The run stopped before it promoted. */
  | { readonly _tag: "Stopped" };

/** What a `Deploy.host` step waits for: its generation's apply. */
export interface Wait {
  readonly host: string;
  readonly generation: number;
  /** Runs once the generation's switch started, or at once for one that runs. */
  readonly onStart: Effect.Effect<void>;
  /** Hears what the generation's switch waits for, and null once it doesn't. */
  readonly onWaiting: (reason: string | null) => Effect.Effect<void>;
  /** Completes once the run no longer waits: a switch that started is still waited for. */
  readonly stop: Effect.Effect<void>;
}

/** A trial a run's step asks for (`Deploy.trial`). */
export interface Trial {
  readonly host: string;
  readonly system: string;
  readonly probes: Probes;
  readonly run: string;
  readonly step: string;
  /**
   * Puts the system where the host's agent realises it, or says why it couldn't, which ends the trial as
   * died. Runs only before a trial starts, not for one the step already has.
   */
  readonly publish: Effect.Effect<string | undefined>;
  /** Hears the trial's log. */
  readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
  /** Runs once the host's agent took the trial, or at once for one it already runs. */
  readonly onStart: Effect.Effect<void>;
  /** Hears what the trial waits for, and null once it doesn't. */
  readonly onWaiting: (reason: string | null) => Effect.Effect<void>;
  /**
   * Completes once the run no longer wants the trial, as when it is cancelled: one no agent took yet is
   * withdrawn, and one that started is waited for.
   */
  readonly stop: Effect.Effect<void>;
}

/**
 * One reconciler per host, the only place that starts a switch of a host: an Apply job on the agent that
 * deploys the host, one at a time per host, each recorded in `host_applies` from the moment the agent took
 * it. A promotion makes a generation the host's desired one, which its reconciler applies whenever the
 * host's agent is connected; trials (`Deploy.trial`) take their turn. A restarted controller follows the
 * Apply jobs its agents still run, so a switch never starts beside another.
 */
export class Hosts extends Context.Service<
  Hosts,
  {
    /**
     * Makes a step's system its host's newest generation, once the system is pinned: refused when a newer
     * run promoted the same step of the host. The same step asking again, as after a restart, gets the
     * generation it has, until a retry of the step retires it (`retire`).
     */
    readonly promote: (promotion: Promotion) => Effect.Effect<Promoted>;
    /**
     * Waits for a generation's apply: the worker's result once it applied or failed, Skipped once a newer
     * generation was promoted before its switch started, or null when the step stopped waiting first.
     */
    readonly applied: (wait: Wait) => Effect.Effect<JobResult | null>;
    /**
     * Runs a trial once no other switch of its host runs, and waits for its outcome: the worker's result,
     * Died for a worker that was lost, or null for one withdrawn (`stop`). The same step asking again, as
     * after a restart, waits for the same trial or gets its outcome, until a retry of the step retires it
     * (`retire`). A step that stops waiting withdraws a trial no agent took yet; one that started finishes.
     */
    readonly trial: (trial: Trial) => Effect.Effect<JobResult | null>;
    /**
     * The outcome of a step's trial without starting one: waits for the one under way, or undefined when
     * the step has none, as for a cancelled run that a restart left.
     */
    readonly settled: (run: string, step: string) => Effect.Effect<JobResult | undefined>;
  }
>()("calder/controller/Hosts") {}

/** What the reconcilers need of the rest of the controller, which a test fakes. */
export interface World {
  /** Starts an Apply job on its host's agent and waits for its result (Jobs `run`), however long the host is away. */
  readonly run: (
    spec: ApplyJob,
    options: {
      readonly onEvent: (event: JobEvent) => Effect.Effect<void>;
      /**
       * Runs once the agent took the job, before it hears of it, with whether its worker writes the host's
       * record of switches (Agents Placement `records`).
       */
      readonly onPlacing: (job: string, records: boolean) => Effect.Effect<void>;
      readonly onWaiting: (reason: string) => Effect.Effect<void>;
      /** Completes once the job is no longer wanted: one no agent took yet ends without a worker. */
      readonly withdraw: Effect.Effect<void>;
    },
  ) => Effect.Effect<{ readonly result: JobResult; readonly id: string }>;
  /** The Apply jobs whose workers ran on while the controller restarted (Jobs `adopted`). */
  readonly adopted: () => ReadonlyArray<{ readonly id: string; readonly spec: ApplyJob }>;
  /**
   * Follows an adopted Apply job to its result (Jobs `reattach`), or null when its worker never started it:
   * it asked for its job only after the restart (Jobs `notStarted`).
   */
  readonly reattach: (
    id: string,
    spec: ApplyJob,
    onEvent: (event: JobEvent) => Effect.Effect<void>,
  ) => Effect.Effect<JobResult | null>;
  /** Drops an Apply job's result from the journal once its outcome is recorded (Jobs `keepsResult`). */
  readonly forget: (id: string) => Effect.Effect<void>;
  /** Lets go of an adopted Apply job that never reached its agent (Jobs `abandon`). */
  readonly abandon: (id: string) => Effect.Effect<void>;
  /** Keeps a system in the binary cache as its host's, best effort (Cache `pin`). */
  readonly pin: (host: string, system: string) => Effect.Effect<void>;
  /**
   * Host deploys that a controller from before promotions placed as steps' jobs and a restart adopted, such
   * as the one whose switch restarted the controller into this one: each switches its host until `done`.
   */
  readonly deploying: () => ReadonlyArray<{
    readonly host: string;
    readonly done: Effect.Effect<void>;
  }>;
  /** Writes into the log of a promotion's step, where the applies of its generation log. */
  readonly log: (run: string, step: string) => (event: JobEvent) => Effect.Effect<void>;
  /** The agent that deploys `host` (Config `agents.deploys`), whose reports alone say what it runs (`view`). */
  readonly agentOf: (host: string) => string | undefined;
}

/** The counter generations come from, which host leases drew their fences from: every fence a host saw is older. */
const fenceOf = (host: string) => `fence:host:${host}`;

const keptGenerations = 50;

const keptSwitches = 200;

/**
 * How many died applies of its generation end a `Deploy.host` wait died, as the path before promotions ran a
 * lost deploy three times in all. The host's reconciler goes on retrying; a host that is away only waits.
 */
const diedAttempts = 3;

/** How long a desired generation whose apply died waits before it runs again: 30 s, doubling to 30 minutes. */
export const backoff = (died: number) => Math.min(30_000 * 2 ** Math.max(0, died - 1), 1_800_000);

/** How often a switch's outcome is written again while SQLite refuses it: from 100 ms, doubling to 30 s. */
const endedAgain = Schedule.min([
  Schedule.exponential("100 millis"),
  Schedule.spaced("30 seconds"),
]);

const appliesOfWant = (want: Desired, newest: ReadonlyArray<Switch>) =>
  newest.filter((s) => s.kind === "apply" && s.generation === want.generation);

/**
 * How many of the newest applies of the host's desired generation died in a row, trials between them or not,
 * whether another attempt runs or not: 0 once one applied or failed, and before any.
 */
export const diedInARow = (want: Desired | undefined, newest: ReadonlyArray<Switch>) => {
  if (want === undefined) return 0;
  const mine = appliesOfWant(want, newest).filter((s) => s.status !== "applying");

  const alive = mine.findIndex((s) => s.status !== "died");

  return alive === -1 ? mine.length : alive;
};

/** What a host's reconciler does next. */
export type Next =
  | { readonly _tag: "Idle" }
  /** The desired generation's apply died; it runs again `at`. */
  | { readonly _tag: "Later"; readonly at: number; readonly reason: string }
  | { readonly _tag: "Apply"; readonly attempt: number };

/**
 * What a host's reconciler does next, from its desired generation and its newest switches, newest first:
 * nothing while the host applied it last, or it failed there (only a newer promotion goes on); apply it
 * again once its died attempts' backoff passed, trials since or not; else apply it, as after a trial or a
 * newer promotion.
 */
export const next = (
  want: Desired | undefined,
  newest: ReadonlyArray<Switch>,
  now: number,
  wait: (died: number) => number = backoff,
): Next => {
  if (want === undefined) return { _tag: "Idle" };

  const mine = appliesOfWant(want, newest);

  if (mine.some((s) => s.status === "failed")) return { _tag: "Idle" };
  const last = newest[0];

  if (last?.kind === "apply" && last.generation === want.generation && last.status !== "died")
    return { _tag: "Idle" };
  const died = diedInARow(want, newest);

  if (died > 0) {
    const at = (mine[0]!.endedAt ?? now) + wait(died);

    if (now < at) return { _tag: "Later", at, reason: mine[0]!.reason };
  }

  return { _tag: "Apply", attempt: mine.length + 1 };
};

/** A step's events, kept until a step listens, as after a restart. */
const listener = () => {
  const buffer: Array<JobEvent> = [];
  let target: ((event: JobEvent) => Effect.Effect<void>) | undefined;

  return {
    emit: (event: JobEvent) =>
      Effect.suspend(() => target?.(event) ?? Effect.sync(() => void buffer.push(event))),
    listen: (onEvent: (event: JobEvent) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        while (buffer.length > 0) yield* onEvent(buffer.shift()!);
        target = onEvent;
      }),
  };
};

/**
 * How a worker's result counts for the host: only its own `DeployFailed` fails the generation. A worker that
 * was lost, died or timed out says nothing for sure of the switch, which may go on without it, as Darwin's
 * activation does: that attempt died, and the next one finds what the host runs.
 */
const statusOf = (result: JobResult) =>
  result._tag === "Passed"
    ? { status: "applied", reason: "" }
    : result._tag === "Failed" && result.tag === "DeployFailed"
      ? { status: "failed", reason: result.message }
      : { status: "died", reason: "message" in result ? result.message : result._tag };

/** Retires the trials and promotions of a run's steps that ended, so the steps' retry runs them again (Runs `retry`). */
export const retire = (run: string, steps: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`update host_applies set retired = 1 where run_id = ${run} and ${sql.in("step", steps)}
      and status != 'applying'`;
    yield* sql`update host_generations set retired = 1 where run_id = ${run} and ${sql.in("step", steps)}`;
  });

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** `wait` is how long a died apply waits before it runs again (`backoff`). */
export const make = (world: World, wait: (died: number) => number = backoff) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scope = yield* Scope.Scope;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /**
     * Writes how a switch ended, again until it lands, as once SQLite failed for a while: the step that waits
     * reads it there, and the host's reconciler goes on from it.
     */
    const ended = <A>(write: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      write.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("recording how a host's switch ended failed; trying again", error),
        ),
        Effect.retry(endedAgain),
        db,
      );

    interface Host {
      readonly lock: Semaphore.Semaphore;
      readonly pinsInOrder: Semaphore.Semaphore;
      changed: Deferred.Deferred<void>;
      holder: string | null;
      applying: { readonly generation: number; waiting: string | null } | null;
      reconciling: boolean;
    }

    const hosts = new Map<string, Host>();

    const hostOf = (host: string) => {
      let h = hosts.get(host);

      if (h === undefined) {
        h = {
          lock: Semaphore.makeUnsafe(1),
          pinsInOrder: Semaphore.makeUnsafe(1),
          changed: Deferred.makeUnsafe(),
          holder: null,
          applying: null,
          reconciling: false,
        };
        hosts.set(host, h);
      }

      return h;
    };

    const changed = (host: string) =>
      Effect.sync(() => {
        const h = hostOf(host);
        const was = h.changed;
        h.changed = Deferred.makeUnsafe();
        Deferred.doneUnsafe(was, Exit.void);
      });

    const wantOf = (host: string) =>
      Effect.map(
        db(sql<GenerationRow>`select host, generation, system, probes, run_id, run, step, created_at,
          drift_before from host_generations where host = ${host} order by generation desc limit 1`),
        ([row]) => (row === undefined ? undefined : desiredOf(row)),
      );

    const pruned = (host: string) =>
      sql`delete from host_applies where host = ${host} and status != 'applying'
        and id < (select min(id) from (select id from host_applies where host = ${host}
          order by id desc limit ${keptSwitches}))
        and not (kind = 'apply'
          and generation = (select max(generation) from host_generations where host = ${host}))`.pipe(
        Effect.ignoreCause,
      );

    const opened = (
      spec: ApplyJob,
      job: string,
      step: { run: string; step: string } | null,
      records: boolean,
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const owner = spec.trial ?? step;

        const want = spec.trial === null ? undefined : yield* wantOf(spec.host);
        const agent = world.agentOf(spec.host);

        const before =
          spec.trial === null
            ? null
            : driftSince(
                want,
                yield* db(switches(spec.host)),
                (yield* db(list)).find((kept) => kept.host === spec.host && kept.agent === agent),
              );

        yield* db(sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at,
            records, drift_before, drift_for)
          values (${spec.host}, ${spec.trial === null ? "apply" : "trial"}, ${spec.fence}, ${spec.system}, ${job},
            ${owner?.run ?? null}, ${owner?.step ?? null}, 'applying', ${now}, ${records ? 1 : 0}, ${before},
            ${spec.trial === null ? null : (want?.generation ?? 0)})
          on conflict (job) do nothing`);
        yield* pruned(spec.host);
      });

    /**
     * Opens the row of a desired generation's apply as its agent takes it, unless a newer generation was
     * promoted meanwhile, in one statement, so a promotion's wait never gives way to a switch that starts
     * after it: the agent then never hears of the job.
     */
    const placedUnlessNewer = (
      spec: ApplyJob,
      job: string,
      step: { run: string; step: string },
      records: boolean,
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        const rows = yield* db(sql<{
          id: number;
        }>`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at, records)
          select ${spec.host}, 'apply', ${spec.fence}, ${spec.system}, ${job}, ${step.run}, ${step.step}, 'applying', ${now},
            ${records ? 1 : 0}
          where not exists (select 1 from host_generations where host = ${spec.host} and generation > ${spec.fence})
          returning id`);

        if (rows.length === 0)
          return yield* Effect.die(new Error(`a newer generation of ${spec.host} was promoted`));
        yield* pruned(spec.host);
      });

    /** Records the outcome of `job`, and what its step gets: a lost worker's says what the host runs. */
    const closed = (spec: ApplyJob, job: string, result: JobResult) =>
      Effect.gen(function* () {
        const { status, reason: said } = statusOf(result);

        const [state] =
          result._tag === "Lost"
            ? yield* db(
                sql<{
                  running: string | null;
                }>`select running from host_states where host = ${spec.host}`,
              )
            : [];

        const reason =
          state?.running === null || state?.running === undefined
            ? said
            : `${said}; ${spec.host} runs ${state.running}`;

        // A died attempt's step gets Died whatever the job ended with, such as a timeout's Failed.
        const outcome: JobResult = status === "died" ? { _tag: "Died", message: reason } : result;

        const now = yield* Clock.currentTimeMillis;
        yield* ended(sql`update host_applies set status = ${status}, reason = ${reason}, result = ${JSON.stringify(outcome)},
          ended_at = ${now}, agent_went = ${agentWent(result) ? 1 : 0} where job = ${job}`);
        yield* world.forget(job);

        return outcome;
      });

    // Apply jobs whose workers ran on while the controller restarted: followed before anything else may
    // switch their hosts. A row whose worker none runs any more ended unseen.
    // One whose row is missing never reached its agent, which hears of a job only once its row is in
    // (`placedUnlessNewer`): its placement was journaled, and the controller stopped before the row.
    const journaled = world.adopted();

    const recorded = new Set(
      (yield* db(sql<{ job: string }>`select job from host_applies`)).map((r) => r.job),
    );

    for (const { id } of journaled.filter((a) => !recorded.has(a.id))) yield* world.abandon(id);
    const adopted = journaled.filter((a) => recorded.has(a.id));
    const now = yield* Clock.currentTimeMillis;

    const open = yield* db(
      sql<{
        job: string;
        host: string;
      }>`select job, host from host_applies where status = 'applying'`,
    );

    for (const { job } of open.filter((o) => !adopted.some((a) => a.id === o.job)))
      yield* db(sql`update host_applies set status = 'died', ended_at = ${now},
        reason = 'the controller restarted, and no agent runs its worker any more' where job = ${job}`);

    interface Attempt {
      /** The trial's outcome, or null when no switch ran: it was withdrawn, or its worker never started it. */
      readonly outcome: Deferred.Deferred<JobResult | null>;
      readonly withdraw: Deferred.Deferred<void>;
      readonly listener: ReturnType<typeof listener>;
      /** Its agent took it, so it finishes whoever waits. */
      placed: boolean;
      /** Its job, once its agent took it: the job of its `host_applies` row. */
      job: string | undefined;
      /** The step that waits: told once the agent took it. */
      started: Effect.Effect<void>;
    }

    const attempt = (job: string | undefined, started: Effect.Effect<void>): Attempt => ({
      outcome: Deferred.makeUnsafe(),
      withdraw: Deferred.makeUnsafe(),
      listener: listener(),
      placed: job !== undefined,
      job,
      started,
    });

    // The trials this controller follows, by run and step.
    const attempts = new Map<string, Attempt>();
    const keyOf = (run: string, step: string) => `${run}\0${step}`;

    /** Lets go of an attempt, unless its step started another since. */
    const drop = (key: string | undefined, attempt: Attempt) =>
      Effect.sync(() => {
        if (key !== undefined && attempts.get(key) === attempt) attempts.delete(key);
      });

    /**
     * The outcome of an attempt whose own work failed, as when the jobs journal can't be written on a full
     * disk: died, so its step ends rather than waits, and so does its row. A stopping controller's
     * interruption stays one.
     */
    const broke =
      (failed: Attempt) =>
      (cause: Cause.Cause<never>): Effect.Effect<JobResult | null> => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const reason = `the host's reconciler failed: ${Cause.pretty(cause).split("\n")[0]}`;
        const outcome: JobResult = { _tag: "Died", message: reason };

        return Effect.gen(function* () {
          if (failed.job === undefined) return outcome;
          const now = yield* Clock.currentTimeMillis;
          yield* ended(sql`update host_applies set status = 'died', reason = ${reason}, result = ${JSON.stringify(outcome)},
            ended_at = ${now} where job = ${failed.job} and status = 'applying'`);

          return outcome;
        });
      };

    /** Gone from `attempts` before its step hears of it, so a step that asks again starts afresh. */
    const decided = (key: string | undefined, attempt: Attempt, outcome: JobResult | null) =>
      drop(key, attempt).pipe(Effect.andThen(Deferred.succeed(attempt.outcome, outcome)));

    const trialEnded = (run: string, step: string) =>
      Effect.map(
        db(sql<{
          reason: string;
          result: string | null;
        }>`select reason, result from host_applies where kind = 'trial' and run_id = ${run} and step = ${step}
          and status != 'applying' and retired = 0 order by id desc limit 1`),
        ([row]): JobResult | undefined =>
          row === undefined
            ? undefined
            : row.result === null
              ? { _tag: "Died", message: row.reason }
              : (JSON.parse(row.result) as JobResult),
      );

    // One permit per host, however many of its workers ran on, also steps' jobs of host deploys from before
    // promotions, so the restart never waits on itself. Each is known before the layer is up, so a step that
    // asks finds its trial.
    const deploying = world.deploying();

    for (const host of new Set(
      [...adopted, ...deploying.map((d) => ({ spec: d }))].map((a) => a.spec.host),
    )) {
      const h = hostOf(host);
      yield* h.lock.take(1);
      h.holder = `${host}'s switch from before the controller restarted`;
      const follows = deploying.filter((d) => d.host === host).map((d) => d.done);

      for (const { id, spec } of adopted.filter((a) => a.spec.host === host)) {
        const want =
          spec.trial === null
            ? yield* db(
                sql<{
                  run_id: string;
                  step: string;
                }>`select run_id, step from host_generations where host = ${host} and generation = ${spec.fence}`,
              )
            : [];

        const owner = want[0] === undefined ? null : { run: want[0].run_id, step: want[0].step };
        const followed = attempt(id, Effect.void);
        const key = spec.trial === null ? undefined : keyOf(spec.trial.run, spec.trial.step);

        if (key !== undefined) attempts.set(key, followed);

        const log =
          spec.trial !== null
            ? followed.listener.emit
            : owner === null
              ? () => Effect.void
              : world.log(owner.run, owner.step);

        follows.push(
          world.reattach(id, spec, log).pipe(
            Effect.flatMap((result) =>
              result === null
                ? db(sql`delete from host_applies where job = ${id}`).pipe(
                    Effect.andThen(world.forget(id)),
                    Effect.as(null),
                  )
                : closed(spec, id, result),
            ),
            Effect.catchCause(broke(followed)),
            Effect.flatMap((outcome) => decided(key, followed, outcome)),
            Effect.ensuring(drop(key, followed)),
          ),
        );
      }

      yield* Effect.all(follows, { concurrency: "unbounded", discard: true }).pipe(
        Effect.ensuring(
          Effect.sync(() => void (h.holder = null)).pipe(
            Effect.andThen(h.lock.release(1)),
            Effect.andThen(changed(host)),
          ),
        ),
        Effect.forkIn(scope),
      );
    }

    const newer = (host: string, generation: number) =>
      Effect.gen(function* () {
        while (true) {
          const signal = hostOf(host).changed;

          if (((yield* wantOf(host))?.generation ?? 0) > generation) return;
          yield* Deferred.await(signal);
        }
      });

    const say = (log: (event: JobEvent) => Effect.Effect<void>, text: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (timestamp) =>
        log({ _tag: "Log", stream: "calder", text, timestamp }),
      );

    const apply = (want: Desired, attempt: number) =>
      Effect.gen(function* () {
        const h = hostOf(want.host);
        const log = world.log(want.run, want.step);

        const spec: ApplyJob = {
          _tag: "Apply",
          host: want.host,
          fence: want.generation,
          system: want.system,
          probes: want.probes,
          trial: null,
        };

        let placed: string | undefined;
        h.applying = { generation: want.generation, waiting: null };
        h.holder = `${want.host}'s apply of generation ${want.generation}`;
        yield* changed(want.host);
        yield* say(
          log,
          `${want.host}'s reconciler applies generation ${want.generation}${attempt > 1 ? `, attempt ${attempt}` : ""}`,
        );

        const ran = Effect.gen(function* () {
          const { result, id } = yield* world.run(spec, {
            onEvent: log,
            onPlacing: (job, records) =>
              placedUnlessNewer(spec, job, { run: want.run, step: want.step }, records).pipe(
                Effect.andThen(Effect.sync(() => void (placed = job))),
                Effect.andThen(changed(want.host)),
              ),
            onWaiting: (reason) =>
              Effect.sync(() => {
                if (h.applying !== null) h.applying.waiting = reason;
              }).pipe(Effect.andThen(changed(want.host))),
            withdraw: newer(want.host, want.generation),
          });

          if (placed === undefined)
            return yield* say(log, `a newer generation of ${want.host} replaced this one`);
          const outcome = yield* closed(spec, id, result);

          if (outcome._tag !== "Passed")
            yield* say(
              log,
              `generation ${want.generation}'s apply ${statusOf(outcome).status}: ${statusOf(outcome).reason}`,
            );
        });

        // An apply whose own work failed after its agent took it, as on a full disk, ends died, so it neither
        // stays open nor keeps its step waiting until a restart.
        yield* ran.pipe(
          Effect.tapCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.gen(function* () {
                if (placed === undefined) return;
                const reason = `the host's reconciler failed: ${Cause.pretty(cause).split("\n")[0]}`;
                const now = yield* Clock.currentTimeMillis;
                yield* ended(sql`update host_applies set status = 'died', reason = ${reason},
                  result = ${JSON.stringify({ _tag: "Died", message: reason })}, ended_at = ${now}
                  where job = ${placed} and status = 'applying'`);
              }),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const h = hostOf(want.host);
            h.applying = null;
            h.holder = null;
          }).pipe(Effect.andThen(changed(want.host))),
        ),
      );

    const reconcile = (host: string) =>
      Effect.gen(function* () {
        const h = hostOf(host);

        while (true) {
          const signal = h.changed;

          const waits = yield* h.lock
            .withPermits(1)(
              Effect.gen(function* () {
                const want = yield* wantOf(host);

                const decision = next(
                  want,
                  yield* db(switches(host)),
                  yield* Clock.currentTimeMillis,
                  wait,
                );

                if (decision._tag === "Apply") yield* apply(want!, decision.attempt);

                return decision;
              }),
            )
            .pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning(`${host}'s reconciler failed`, cause).pipe(
                    Effect.as({ _tag: "Later", at: Date.now() + 30_000, reason: "" } as const),
                  ),
              ),
            );

          if (waits._tag === "Apply") continue;
          const now = yield* Clock.currentTimeMillis;

          yield* waits._tag === "Later"
            ? Deferred.await(signal).pipe(
                Effect.timeoutOrElse({
                  duration: Math.max(0, waits.at - now),
                  orElse: () => Effect.void,
                }),
              )
            : Deferred.await(signal);
        }
      });

    const reconciling = (host: string) =>
      Effect.suspend(() => {
        const h = hostOf(host);

        if (h.reconciling) return Effect.void;
        h.reconciling = true;

        return Effect.asVoid(Effect.forkIn(reconcile(host), scope));
      });

    /** Puts the host's pin back on its newest generation's system, in turn with promotions. */
    const repinned = (host: string) =>
      hostOf(host).pinsInOrder.withPermits(1)(
        Effect.flatMap(wantOf(host), (want) =>
          want === undefined ? Effect.void : world.pin(host, want.system),
        ),
      );

    // A promotion the last controller pinned but never recorded left the pin on a system the host shouldn't
    // run, and the cache keeps the one it should only for its retention.
    for (const { host } of yield* db(
      sql<{ host: string }>`select distinct host from host_generations`,
    )) {
      yield* reconciling(host);
      yield* Effect.forkIn(repinned(host), scope);
    }

    const start = (trial: Trial, key: string) =>
      Effect.gen(function* () {
        const started = attempt(undefined, trial.onStart);
        const withdrawn = Deferred.await(started.withdraw);
        const h = hostOf(trial.host);
        let held = false;

        /** Takes the host's permit once it is free, or none once the trial was withdrawn: false then. */
        const permitUnlessWithdrawn = Effect.gen(function* () {
          while (true) {
            const free = h.lock.withPermits(1)(Effect.void);

            if (!(yield* Effect.raceFirst(Effect.as(free, true), Effect.as(withdrawn, false))))
              return false;

            if (yield* h.lock.takeIfAvailable(1)) return true;
          }
        });

        const body = Effect.gen(function* () {
          if (h.holder !== null) yield* trial.onWaiting(`${h.holder}, which runs first`);
          held = yield* permitUnlessWithdrawn;

          if (!held) return null;
          yield* trial.onWaiting(null);

          if (Deferred.isDoneUnsafe(started.withdraw)) return null;
          h.holder = `a trial of ${trial.host} for ${trial.run} ${trial.step}`;
          yield* changed(trial.host);

          const fence = yield* db(Counters.current(fenceOf(trial.host)));

          const spec: ApplyJob = {
            _tag: "Apply",
            host: trial.host,
            fence,
            system: trial.system,
            probes: trial.probes,
            trial: { run: trial.run, step: trial.step },
          };

          const { result, id } = yield* world.run(spec, {
            onEvent: started.listener.emit,
            // An agent that takes it once it was withdrawn never hears of it (Agents `run`'s `placing`).
            onPlacing: (job, records) =>
              Deferred.isDoneUnsafe(started.withdraw)
                ? Effect.die(new Error("the trial was withdrawn"))
                : opened(spec, job, null, records).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        started.placed = true;
                        started.job = job;
                      }),
                    ),
                    Effect.andThen(Effect.suspend(() => started.started)),
                  ),
            onWaiting: trial.onWaiting,
            withdraw: withdrawn,
          });

          if (!started.placed && Deferred.isDoneUnsafe(started.withdraw)) return null;

          return yield* closed(spec, id, result);
        }).pipe(
          Effect.catchCause(broke(started)),
          Effect.flatMap((outcome) => decided(key, started, outcome)),
          Effect.ensuring(
            Effect.suspend(() =>
              held
                ? Effect.sync(() => void (h.holder = null)).pipe(
                    Effect.andThen(h.lock.release(1)),
                    Effect.andThen(changed(trial.host)),
                  )
                : Effect.void,
            ).pipe(Effect.andThen(drop(key, started))),
          ),
        );

        attempts.set(key, started);
        // The reconciler's, not the step's: a step that stops waiting only withdraws it.
        yield* Effect.forkIn(body, scope);

        return started;
      });

    type Outcome =
      | { readonly _tag: "Ended"; readonly result: JobResult }
      | { readonly _tag: "Started" }
      | { readonly _tag: "Waiting"; readonly reason: string | null };

    const outcomeOf = (host: string, generation: number): Effect.Effect<Outcome> =>
      Effect.gen(function* () {
        // The newest generation first: a newer promotion leaves no later apply of this one (`placedUnlessNewer`).
        const want = yield* wantOf(host);
        const mine = yield* db(appliesOf(host, generation));
        const died = (s: Switch): JobResult => ({ _tag: "Died", message: s.reason });
        let deaths = 0;

        // In the order its attempts ran, so a step that waits again after a restart ends as one that waited
        // throughout: at the first that applied or failed, or at the `diedAttempts`th death.
        for (const s of mine.toReversed()) {
          if (s.status === "applied" || s.status === "failed")
            return { _tag: "Ended", result: s.result ?? died(s) };

          if (s.status === "died" && ++deaths >= diedAttempts)
            return { _tag: "Ended", result: died(s) };
        }

        if (mine[0]?.status === "applying") return { _tag: "Started" };

        if (want !== undefined && want.generation > generation)
          return {
            _tag: "Ended",
            result:
              mine[0] === undefined
                ? {
                    _tag: "Skipped",
                    reason: `#${want.number} promoted a newer generation of ${host}`,
                  }
                : died(mine[0]),
          };

        const h = hostOf(host);

        const decision = next(
          want,
          yield* db(switches(host)),
          yield* Clock.currentTimeMillis,
          wait,
        );

        const reason =
          h.applying?.generation === generation
            ? h.applying.waiting
            : h.holder !== null
              ? `${h.holder}, which runs first`
              : decision._tag === "Later"
                ? `its last apply died (${decision.reason}); it runs again at ${clock.format(decision.at)}`
                : null;

        return { _tag: "Waiting", reason };
      });

    return Hosts.of({
      promote: (promotion) =>
        hostOf(promotion.host).pinsInOrder.withPermits(1)(
          Effect.gen(function* () {
            const { host, run, step } = promotion;
            const mine = yield* db(promotionOf(run.id, step));

            if (mine !== undefined)
              return { _tag: "Promoted", generation: mine.generation } as const;

            const [newest] = yield* db(sql<{
              run: number | null;
            }>`select max(run) as run from host_generations where host = ${host}
              and project = ${promotion.project} and step = ${step}`);

            if (newest?.run !== null && newest !== undefined && newest.run > run.number)
              return {
                _tag: "Skipped",
                reason: `#${newest.run} promoted ${step} of ${host} since, so this older run doesn't deploy`,
              } as const;

            const staleness = promotion.stale.pipe(
              Effect.timeout(staleAfter),
              Effect.catchCause(() => promotion.unsure ?? Effect.undefined),
            );

            const stale = yield* staleness;

            if (stale !== undefined) return { _tag: "Skipped", reason: stale } as const;

            const pinned = yield* Effect.raceFirst(
              Effect.map(promotion.pin(promotion.system), (reason) => ({ reason })),
              Effect.as(promotion.stop, undefined),
            );

            /** Puts the host's pin back on what it should run, after this promotion's pin may have landed. */
            const putBack = Effect.gen(function* () {
              const want = yield* wantOf(host);
              const failed = want === undefined ? undefined : yield* promotion.pin(want.system);

              if (failed !== undefined)
                yield* Effect.logWarning(`${host}'s pin stays on ${promotion.system}: ${failed}`);
            });

            if (pinned === undefined)
              return yield* putBack.pipe(Effect.as({ _tag: "Stopped" } as const));

            if (pinned.reason !== undefined)
              return { _tag: "Unpinned", reason: pinned.reason } as const;

            // The branch may move on while a slow cache pins. Then the host's pin goes back to what the host
            // should run, best effort.
            const late = yield* Effect.raceFirst(
              Effect.map(staleness, (reason) => ({ reason })),
              Effect.as(promotion.stop, undefined),
            );

            const moved = late?.reason;

            if (late === undefined || moved !== undefined) {
              yield* putBack;

              return moved === undefined
                ? ({ _tag: "Stopped" } as const)
                : ({ _tag: "Skipped", reason: moved } as const);
            }

            const now = yield* Clock.currentTimeMillis;

            // A cancel commits its row before it signals: one that came after the branch check is read here,
            // in the transaction that would record the promotion.
            const generation = yield* db(
              sql.withTransaction(
                Effect.gen(function* () {
                  const [cancelled] = yield* sql<{
                    id: string;
                  }>`select id from runs where id = ${run.id} and status = 'cancelled'`;

                  if (cancelled !== undefined) return undefined;
                  const by = promotion.begin === undefined ? undefined : yield* promotion.begin;

                  if (by !== undefined) return { by };
                  const agent = world.agentOf(host);
                  const generation = yield* Counters.nextAtLeast(fenceOf(host), now);
                  const recent = yield* switches(host);
                  const kept = (yield* list).find((k) => k.host === host && k.agent === agent);

                  const want = yield* wantOf(host);

                  // How long the host has been behind, which this promotion's drift starts from
                  // (`driftSince`): none if it already runs this system, however far behind the one before.
                  const before =
                    want === undefined ||
                    driftSince(
                      { ...want, generation, system: promotion.system, at: now, driftBefore: null },
                      recent,
                      kept,
                    ) === null
                      ? null
                      : driftSince(want, recent, kept);

                  yield* sql`insert into host_generations (host, generation, system, probes, project, run_id,
                    run, step, revision, created_at, drift_before) values (${host}, ${generation},
                    ${promotion.system}, ${JSON.stringify(promotion.probes)}, ${promotion.project}, ${run.id},
                    ${run.number}, ${step}, ${run.revision}, ${now}, ${before})`;
                  yield* sql`delete from host_generations where host = ${host}
                    and generation < (select min(generation) from (select generation from host_generations
                      where host = ${host} order by generation desc limit ${keptGenerations}))
                    and generation not in (select max(generation) from host_generations where host = ${host}
                      group by project, step)`;

                  return generation;
                }),
              ),
            ).pipe(
              // One that can't be recorded, as on a full disk, leaves the host's pin on what it should run. A
              // stopping controller's interruption leaves that to the next start's re-pin.
              Effect.tapCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () =>
                  putBack.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning(`putting ${host}'s pin back failed`, cause),
                    ),
                  ),
              ),
            );

            if (generation === undefined)
              return yield* putBack.pipe(Effect.as({ _tag: "Stopped" } as const));

            if (typeof generation === "object")
              return yield* putBack.pipe(
                Effect.as({ _tag: "Skipped", reason: generation.by } as const),
              );
            yield* reconciling(host);
            yield* changed(host);

            return { _tag: "Promoted", generation } as const;
          }),
        ),
      applied: ({ host, generation, onStart, onWaiting, stop }) =>
        Effect.gen(function* () {
          let stopped = false;
          let started = false;
          let said: string | null | undefined;

          while (true) {
            const signal = hostOf(host).changed;
            const outcome = yield* outcomeOf(host, generation);

            if (outcome._tag === "Ended") return outcome.result;

            if (outcome._tag === "Started") {
              if (!started) yield* onStart;
              started = true;
            } else {
              if (stopped) return null;

              if (outcome.reason !== said) yield* onWaiting(outcome.reason);
              said = outcome.reason;
            }

            if (stopped) yield* Deferred.await(signal);
            else
              stopped = yield* Effect.raceFirst(
                Effect.as(Deferred.await(signal), false),
                Effect.as(stop, true),
              );
          }
        }),
      trial: (trial) =>
        Effect.gen(function* () {
          const key = keyOf(trial.run, trial.step);

          // Again while a worker a restart left never started its trial, which then switched nothing.
          while (true) {
            let followed = attempts.get(key);

            if (followed === undefined) {
              const outcome = yield* trialEnded(trial.run, trial.step);

              if (outcome !== undefined) return outcome;

              // A run that stopped, or stops meanwhile, gets no trial, whatever the publish says.
              const published = yield* Effect.raceFirst(
                Effect.as(trial.stop, undefined),
                Effect.map(trial.publish, (unpublished) => ({ unpublished })),
              );

              if (published === undefined) return null;

              if (published.unpublished !== undefined)
                return { _tag: "Died", message: published.unpublished } satisfies JobResult;
              followed = yield* start(trial, key);
            } else {
              followed.started = trial.onStart;

              if (followed.placed) yield* trial.onStart;
            }

            const current = followed;
            const withdraw = Deferred.succeed(current.withdraw, undefined);
            yield* current.listener.listen(trial.onEvent);

            const first = yield* Effect.raceFirst(
              Effect.map(Deferred.await(current.outcome), (outcome) => ({ outcome })),
              Effect.as(trial.stop, undefined),
            ).pipe(Effect.onInterrupt(() => withdraw));

            // Its own outcome says what came of a withdrawal: null, or the result of one its agent took.
            if (first === undefined)
              return yield* withdraw.pipe(
                Effect.andThen(Deferred.await(current.outcome)),
                Effect.onInterrupt(() => withdraw),
              );

            if (first.outcome !== null) return first.outcome;
          }
        }),
      settled: (run, step) =>
        Effect.suspend(() => {
          const followed = attempts.get(keyOf(run, step));

          return followed === undefined
            ? trialEnded(run, step)
            : Effect.map(Deferred.await(followed.outcome), (outcome) => outcome ?? undefined);
        }),
    });
  });

/**
 * How long the host's switch command may take, which its own deadline bounds: 2 hours in Calder's
 * calder-switch on NixOS and on Darwin (nix/modules/switch.nix, darwin-switch.nix), plus a margin.
 */
const switchWithin = Duration.minutes(130);

/**
 * How long an Apply job may run, from when its worker started, before the controller stops it: longer than
 * everything its worker bounds itself (realising the system and the one to go back to, the switch and the
 * switch back, the probes after each), so it stops only a worker that hung past those. One it stopped
 * earlier could leave an activation running that the next attempt's switch then queued behind.
 */
export const applyTimeout = (spec: ApplyJob) =>
  2 * (Duration.toMillis(realiseWithin) + Duration.toMillis(switchWithin) + spec.probes.withinMs);

/**
 * Writes the events of a generation's applies into the log of the step that promoted it (StepLog `logTo`),
 * live only while that step runs: an apply runs on after its step ended, as after a wait that gave up on
 * it, or a promotion that doesn't wait for it.
 */
export const stepLog =
  (sql: SqlClient.SqlClient, logTo: ReturnType<typeof StepLog.logTo>) =>
  (runId: string, step: string) => {
    const runs = sql<Pick<Rows.StepRow, "status">>`select status from steps
      where run_id = ${runId} and name = ${step}`.pipe(
      Effect.map(([row]) => row !== undefined && !Rows.terminal(row.status)),
      Effect.orElseSucceed(() => false),
    );

    /** Null once the run turned out to be gone. */
    let write: ((event: JobEvent) => Effect.Effect<void>) | null | undefined;

    return (event: JobEvent) =>
      Effect.gen(function* () {
        if (write === undefined) {
          const run = yield* Rows.loadRun(runId);
          const row = run === undefined ? undefined : yield* Rows.loadStep(runId, step);
          write =
            run === undefined ? null : logTo(run, step, row?.span_id ?? run.span_id, null, runs);
        }

        if (write !== null) yield* write(event);
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  };

/** The reconcilers of the controller's hosts, on Jobs. */
export const layer = Layer.effect(Hosts)(
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const cache = yield* Cache;
    const sql = yield* SqlClient.SqlClient;
    const config = yield* Config;

    return yield* make({
      run: (spec, options) =>
        jobs.run(spec, {
          pool: "trusted",
          host: spec.host,
          adoptable: true,
          keepsResult: true,
          timeout: applyTimeout(spec),
          onEvent: options.onEvent,
          onPlacing: (id, placement) => options.onPlacing(id, placement.records === true),
          onWaiting: options.onWaiting,
          withdraw: options.withdraw,
        }),
      adopted: () =>
        jobs
          .adopted()
          .flatMap((a) => (a.spec._tag === "Apply" ? [{ id: a.id, spec: a.spec }] : [])),
      reattach: (id, spec, onEvent) =>
        Effect.map(jobs.reattach(id, onEvent, applyTimeout(spec)), (done) =>
          neverStarted(done.result) ? null : done.result,
        ),
      forget: (id) => sql`delete from jobs where id = ${id}`.pipe(Effect.orDie, Effect.asVoid),
      abandon: jobs.abandon,
      pin: (host, system) =>
        cache.pin(pinName(`host-${host}`), system).pipe(
          Effect.catch((failed) =>
            Effect.logWarning(
              `keeping ${host}'s system ${system} in the binary cache failed: ${failed.reason}`,
            ),
          ),
          Effect.asVoid,
        ),
      deploying: () =>
        jobs
          .adopted()
          .flatMap((a) =>
            a.spec._tag === "Step" && a.spec.deploy !== undefined
              ? [{ host: a.spec.deploy.host, done: jobs.settled(a.id) }]
              : [],
          ),
      log: stepLog(sql, StepLog.logTo(yield* Live, yield* Telemetry)),
      agentOf: (host) => config.agents?.deploys[host]?.agent,
    });
  }),
);
