import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { readFileSync } from "node:fs";
import * as Build from "#/Build.ts";
import * as Evaluators from "#/Evaluators.ts";
import * as Exec from "#/Exec.ts";
import * as HostMemory from "#/HostMemory.ts";
import { agentToken, sha256 } from "#/Keys.ts";
import {
  type AgentOrder,
  compatibility,
  type EgressPolicy,
  type HostSystem,
  type Pool,
  sandboxed,
  Unauthorized,
} from "#/Protocol.ts";
import { Config } from "./Config.ts";
import * as Hosts from "./Hosts.ts";
import * as Slots from "./Slots.ts";
import * as Waits from "./Waits.ts";

interface Connection {
  readonly name: string;
  readonly platform: string;
  slots: number;
  readonly compatibility: number;
  /** Takes evaluation jobs only. */
  readonly evaluator: boolean;
  /**
   * Takes evaluation jobs of the pools it runs too, while they fit its memory (`calder agent
   * --evaluation-store`).
   */
  readonly evaluates: boolean;
  /**
   * Takes only jobs of other platforms that may run on its own (`also`), and of its own platform those that get
   * no secret or that every plain agent of it is too small for (`outgrows`).
   */
  readonly portableOnly: boolean;
  /** Its egress proxies admit a job's `reach`; older agents' don't, and get no job that reaches hosts. */
  readonly reachesHosts: boolean;
  /** Whose jobs it runs (`calder agent --units`); older agents run trusted jobs only. */
  readonly pools: ReadonlyArray<Pool>;
  /** The host whose deploys it runs (`calder agent --deploys`). */
  readonly deploys: string | null;
  /** Bytes its jobs may hold together (`calder agent --memory`); null where only `slots` count. */
  readonly memory: number | null;
  /** Bytes a job without an expected peak reserves. */
  readonly each: number | null;
  /** The host it runs on, by its hostname; null from older agents. */
  readonly host: string | null;
  /**
   * For an agent that admits by its host's memory (`calder agent --headroom`): that memory as it last
   * said it, null while it couldn't read it, and when the controller heard it. A job beside its others
   * needs room there, and `memory` only places jobs (`holdsWhole`). Null for an agent that only `memory`
   * bounds.
   */
  live: { sample: HostMemory.Live | null; at: number } | null;
  /** Builds of its platform it runs at once, beside `slots` (`calder agent --builds`). */
  readonly builds: number;
  /** Bytes a build beyond `builds` holds as a job (`takesExtra`), or null where it runs none. */
  readonly extraBuildMemory: number | null;
  /** Build evaluations it runs at once beside `slots` (`calder agent --evaluations`); with 0 they take slots. */
  readonly evaluations: number;
  /** Why its host admits no job now (`calder agent --admission`), or null: it then takes only deploys. */
  refusing: string | null;
  /** Why its host takes no new Nix builds now (`calder agent --build-min-free`), or null: other jobs still run there. */
  refusingBuilds: string | null;
  /** True only while refusing ordinary builds yet still above an explicit lower reserved-build floor. */
  allowsReservedBuilds: boolean;
  readonly orders: Queue.Queue<AgentOrder, Unauthorized | Cause.Done>;
  /** The socket its `work` call came on (Effect RPC's client id, which rises within a controller run). */
  readonly socket: number;
  /** Its deploy workers write the host's record of switches (its `work` call's `records`). */
  readonly records: boolean;
}

/** Where a job's worker runs and what of its agent it takes, which a restarted controller takes over (`adopt`). */
export interface Placement {
  readonly agent: string;
  /** When the agent got the job. */
  readonly at: number;
  /** A host deploy, which takes none of the agent's slots. */
  readonly deploy: boolean;
  /** A build, which takes one of the agent's build slots, or with `reserves`, one of its slots as a job (`takesExtra`). */
  readonly build: boolean;
  /** Work nobody waits for, which the agent stops for work that would wait for it (Waiter `background`). */
  readonly background: boolean;
  /** A build evaluation, which a hold on the agent's host waits for (`grantHolds`). */
  readonly evaluation: boolean;
  /** Bytes of the agent's `memory` the job holds a place for. */
  readonly reserves: number;
  /**
   * An evaluation's: the bytes its evaluators may hold together, which can be more than it reserves, and
   * which it keeps beside a hold (`jobsRest`). Unknown for one placed before it was recorded, which counts
   * as the largest there is.
   */
  readonly grant?: number;
  /** Whose job it is, for the project's share of the agents (`load`). Unknown for one placed before it was recorded. */
  readonly project?: string;
  /** A host deploy's: whether its agent's worker writes the host's record of switches (Deploy `reading`). */
  readonly records?: boolean;
  /**
   * The slot it works in within the agent's workspaces, such as `pr/t3code/slot-0` (`run`'s `workspaces`).
   * The journal keeps it in the job's spec, which an adoption reads it from.
   */
  readonly workspace?: string;
}

interface Placed extends Placement {
  readonly exited: Deferred.Deferred<number>;
  /**
   * The controller wants the worker gone: it stopped the job, or never knew it (the worker ran across
   * a restart). Its workspace may belong to another job already, so its agent gets no new jobs until
   * it reports the worker gone.
   */
  stopping: boolean;
}

/** The agent that takes a job, and the slot the job works in there, if it takes one. */
export interface Assigned {
  readonly name: string;
  readonly platform: string;
  readonly workspace: string | null;
  /** Bytes of job memory an evaluation may use there (`evaluatorsOn`), or null for another job, or where nothing bounds it. */
  readonly memory: number | null;
}

/** The systems whose agents may take the job. */
const systemsOf = (w: Pick<Waiter, "platform" | "also">) => [w.platform, ...w.also];

/** A job that waits for an agent. Agents take the waiting jobs in the order the controller's pools take claims (Slots `first`). */
interface Waiter extends Slots.Queued {
  readonly job: { readonly id: string; readonly token: string };
  readonly platform: string;
  /**
   * Who runs it: only an agent that runs this pool's jobs takes it. An evaluator agent, which runs every
   * job as its own user, takes evaluations of the pools that aren't sandboxed (`takesEvaluation`).
   */
  readonly pool: Pool;
  /** Other platforms whose agents may take it too (Jobs `systems`). */
  readonly also: ReadonlyArray<string>;
  /** Hears the agent that takes the job, and its slot there, before the agent hears of it. */
  readonly assigned: (agent: Assigned) => void;
  /** Where on its agent it takes a slot (`run`'s `workspaces`), or null for a job without one. */
  readonly workspaces: string | null;
  /** An evaluation job, which only agents that evaluate take, whatever their platform. */
  readonly evaluation: boolean;
  /**
   * An evaluation nobody waits for, such as the nightly audit's: an agent takes it only while no other
   * evaluation waits, and stops it for the first that would wait for it (`preempt`).
   */
  readonly background: boolean;
  /** A host deploy, which only the agent that deploys this host takes. */
  readonly host: string | null;
  /** A build's derivation: only an agent of its platform that builds takes it, in a build slot. */
  readonly build: string | null;
  /** Hosts a sandboxed job reaches beside the controller's allowlist (EgressPolicy `reach`). */
  readonly reach: ReadonlyArray<string>;
  /** It gets no secret, so an agent of its platform may run it that otherwise takes only other systems' tasks. */
  readonly secretless: boolean;
  /**
   * Bytes it is expected to hold at most, for an evaluation each of its evaluators, or null when its step has
   * no recorded peak.
   */
  readonly memory: number | null;
  /** The most evaluators an evaluation can use at once (`evaluatorsOn`). */
  readonly evaluators: number;
  /** Agents that go first among those that may take it. */
  readonly prefer: ReadonlyArray<string>;
  /** Whether it is a build that still waits for a build slot of one it prefers (`preferFor`). */
  patient: boolean;
  readonly placed: Deferred.Deferred<Placed>;
  /**
   * Completes when the job stops waiting without an agent: the last agent that evaluates left, or for a
   * build, the last that builds it.
   */
  readonly abandoned: Deferred.Deferred<void>;
  readonly onWaiting: (reason: string) => Effect.Effect<void>;
  /** What it was last told it waits for, so an evaluation hears only changes. */
  told: string | null;
  readonly onLog: (text: string) => Effect.Effect<void>;
  /** Ends its wait (Waits), once it leaves the queue. */
  left?: () => void;
  /** A run's evaluation, which goes before all other jobs, unless the run is a background check's. */
  readonly ahead: boolean;
  /** When it asked among the waiters and holds: a hold waits for the evaluations that asked first. */
  readonly order: number;
}

/** What decides which agents run a waiter's kind of job (`runsKind`). */
export type Kind = Pick<
  Waiter,
  "platform" | "also" | "evaluation" | "pool" | "build" | "reach" | "secretless" | "memory" | "host"
>;

/** Memory held on an agent for work outside its jobs (`hold`). */
interface Hold {
  readonly build: Slots.BuildReservation | undefined;
  readonly agent: string;
  readonly bytes: number;
  readonly label: string;
  readonly granted: Deferred.Deferred<void>;
  /**
   * Where it stands: disk keeps no room, waiting reserves memory, draining waits only for
   * the evaluations on its agent's host to end, those running and those that asked first, while none that
   * asks after it starts; or granted at `since`, holding its memory.
   */
  state: "disk" | "waiting" | "draining" | { readonly since: number };
  readonly order: number;
  readonly onWaiting: (reason: string) => Effect.Effect<void>;
  /** The reason it last heard, so it hears only changes. */
  told: string | null;
}

/** An agent whose host sleeps while idle. `wake` wakes the host, and the agent connects once the host is up. */
export interface Sleeper {
  readonly name: string;
  readonly platform: string;
  readonly wake: Effect.Effect<unknown, { readonly message: string }>;
}

/** A sleeper's latest wake. */
interface Wake {
  readonly at: number;
  /** Why it came to nothing; null while it may still bring the agent. */
  failure: string | null;
  connected: boolean;
}

/** A sleeper's host is woken at most once in this time, however many jobs wait for it. */
export const wakeEvery = "2 minutes";

/** How long a wake may take, from the start of its command until the agent connects. */
export const wakeTimeout = "3 minutes";

/** How often a waiting job checks whether a sleeper's host is due for another wake. */
const wakeCheck = "15 seconds";

/**
 * How long a build waits for a build slot of the agent it prefers before another takes it. On 24 Dec
 * fleet's `tower` step went to dev-hauke 13 times: the tower had a slot free 10 times and within 1.2
 * minutes the other 3, and built the step in 1.7 minutes at the median, dev-hauke in 5.3. On 25 Dec, with 5 minutes,
 * dev-hauke still took 3 of 11, in 6.5 to 8.6: the tower had a slot 1.3, 1.8 and 12.4 minutes later. What
 * dev-hauke fetched for one of them, 10 GiB, left its disk too full for any build.
 */
const preferFor = "30 minutes";

/**
 * How long a sleeper's agent must be away before its host is woken. Agents lose the controller for a few
 * seconds about 20 times an hour while their hosts are up, and a wake then only waited for an answer it
 * didn't get: fleet-wake failed the unit, which can roll back a deploy of the controller's host.
 */
export const awayBeforeWake = "1 minute";

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

export interface AgentUsage {
  readonly name: string;
  readonly platform: string;
  readonly slots: number;
  readonly running: number;
  readonly connected: boolean;
  /** Left less than `reconnectGrace` ago, as agents do for a few seconds many times an hour: still one that holds jobs (`holdsWhole`). */
  readonly graced: boolean;
  readonly build: string;
  readonly compatibility: number;
  /** Whether it has the controller's compatibility version; only such agents get jobs. */
  readonly current: boolean;
  /** Whether it takes evaluation jobs only (`calder agent --evaluator`). */
  readonly evaluator: boolean;
  /** Whether it takes evaluation jobs beside its others (`calder agent --evaluation-store`). */
  readonly evaluates: boolean;
  /** Whether it takes little but jobs of other platforms that may run on its own (`calder agent --portable-only`). */
  readonly portableOnly: boolean;
  /** Whose jobs it runs (`calder agent --units`). */
  readonly pools: ReadonlyArray<Pool>;
  /** The host whose deploys it runs (`calder agent --deploys`). */
  readonly deploys: string | null;
  /** Bytes its jobs may hold together (`calder agent --memory`), or null where only `slots` count. */
  readonly memory: number | null;
  /** Bytes a job without an expected peak reserves there. */
  readonly each: number | null;
  /** Its host's name, or null from older agents. */
  readonly host: string | null;
  /** Whether it admits by its host's memory (`calder agent --headroom`); its `memory` then only places jobs. */
  readonly live: boolean;
  /** Builds of its platform it runs at once (`calder agent --builds`). */
  readonly builds: number;
  /** Why its host admits no job now, or null. It then offers no slots and takes only deploys. */
  readonly refusing: string | null;
  /** Why its host takes no new Nix builds now, or null. It then offers no build slots while other jobs go on. */
  readonly refusingBuilds: string | null;
  /** When it last disconnected, while it is away; null while connected or not seen leaving. */
  readonly leftAt: number | null;
  /** Whether it takes no new job, to switch to the controller's Calder once its own have ended. */
  readonly switching: boolean;
  /** How many jobs it would take right now: none while it is away, refusing, behind, switching or stopping a worker. */
  readonly free: number;
  /** How many builds it would take in `builds` right now, as `free` counts jobs. */
  readonly freeBuilds: number;
  /**
   * Bytes a job may still take there, or null where nothing bounds it: what `memory` leaves beside its
   * running jobs, or for an agent that admits by its host's memory, what its host's memory, said recently,
   * leaves beside what its work may still take of what it reserved.
   */
  readonly room: number | null;
  /**
   * Whether it takes a job now whatever the job's size and its room: an agent that admits by its host's
   * memory and runs nothing (`admitsOn`'s first job).
   */
  readonly first: boolean;
  /**
   * Whether it admits by its host's memory and hasn't said it lately (HostMemory `freshFor`): its room is
   * unknown, 0, not a sample with no room, and it takes only its first job.
   */
  readonly stale: boolean;
}

/** What keeps an agent's memory from its next job: who reserved how much, and for which waiting job it keeps room. */
export interface Reservations {
  readonly agent: string;
  /** Whether it admits by its host's memory (`calder agent --headroom`), or fills its `memory`. */
  readonly live: boolean;
  /** Bytes its host has free past its headroom, null while it hasn't said so lately; else its `memory`. */
  readonly free: number | null;
  /**
   * What of `free` the next job may take (`roomOn`), below 0 while more is promised than there is. Null while the
   * agent would take one whatever its size (`firstOn`).
   */
  readonly room: number | null;
  /** The jobs that reserved some of it, by id. */
  readonly jobs: ReadonlyArray<{ readonly job: string; readonly bytes: number }>;
  readonly holds: ReadonlyArray<{
    readonly label: string;
    readonly bytes: number;
    readonly granted: boolean;
  }>;
  /** The waiting job it keeps room for against the jobs behind it (`drainFor`), or null. */
  readonly drain: { readonly job: string; readonly bytes: number } | null;
  /** The slots its jobs take, of those it has, and apart from them its evaluations', where they have their own. */
  readonly slots: { readonly taken: number; readonly of: number };
  readonly evaluations: { readonly taken: number; readonly of: number } | null;
  /** Whether its host stalls on memory, which keeps jobs from starting beside others however much is free. */
  readonly stalls: boolean;
}

/**
 * Bytes a job holds a place for on an agent: its expected peak, or without one the agent's `each`, or its
 * memory over the slots it offers now. On an agent that `memory` bounds, at most all of it, so a job larger
 * than every agent's still runs there alone; on one that admits by its host's memory (`live`), all of it,
 * since the host's memory, not the agent's `memory`, has to hold it.
 */
export const reservation = (
  agent: {
    readonly memory: number | null;
    readonly each: number | null;
    readonly slots: number;
    readonly live?: boolean;
  },
  expected: number | null,
) => {
  const fallback = () =>
    agent.each ??
    (agent.memory === null ? 0 : Math.max(1, Math.floor(agent.memory / Math.max(1, agent.slots))));

  // A job of no known size on an agent that admits by its host's memory and has no `each` or `memory` to
  // size it by reserves all of it: it runs alone there, as its first job.
  return agent.live === true
    ? (expected ?? agent.each ?? (agent.memory === null ? Number.MAX_SAFE_INTEGER : fallback()))
    : agent.memory === null
      ? 0
      : Math.min(agent.memory, expected ?? fallback());
};

/**
 * Whether the agent is known to have room for the whole of a job's expected peak once its other jobs
 * end. One without `memory` isn't: its jobs' own limits are unknown. A job goes only to such agents while
 * one that offers slots is there: on a smaller one it swaps past the agent's memory. t3code's `static`
 * peaks near 7.5 GiB and crawled into its 30-minute timeout on the tower's 4.5 GiB on 4 and 5 Dec, while
 * dev-hauke's 7.5 GiB was busy.
 */
export const holdsWhole = (agent: { readonly memory: number | null }, expected: number | null) =>
  expected === null || (agent.memory !== null && expected <= agent.memory);

/** A size in bytes an agent or a worker sent, or null when it isn't one. */
const bytes = (value: number | null | undefined) =>
  value !== null && value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : null;

/** The host memory an agent sent, or null when it isn't one. */
const liveOf = (room: HostMemory.Live | null | undefined): HostMemory.Live | null =>
  room !== null &&
  room !== undefined &&
  Number.isFinite(room.free) &&
  Number.isFinite(room.pressure) &&
  room.pressure >= 0
    ? {
        free: room.free,
        pressure: room.pressure,
        held: Object.fromEntries(
          Object.entries(room.held ?? {}).filter(([, held]) => Number.isFinite(held) && held >= 0),
        ),
      }
    : null;

/**
 * How long an agent's evaluation may run before the controller stops it (Jobs `expire`), so a hung one
 * frees the agent for the evaluations waiting behind it. From 1 to 4 Dec, fleet's 80 builds
 * evaluated in 13.4 minutes at most, and pushing their derivations took up to 12 more.
 */
export const evaluationTimeout = Duration.minutes(40);

/**
 * How long a job of an agent that evaluates counts as progress for the evaluations waiting behind it: until
 * the controller stops an evaluation, `evaluationTimeout` and the 5 minutes Jobs `timeoutGrace` gives it
 * past that.
 */
export const evaluationCap = "45 minutes";

/** How long a build's granted hold counts as progress for the evaluations it holds back: 3x infra's 5 minutes. */
const holdCap = "15 minutes";

/**
 * How long evaluations keep waiting for the agents that evaluate, once all lost the controller, to come
 * back, before the controller evaluates them itself. A loaded srv-2 cuts every agent off for seconds at a time, on 4 Dec for
 * hours, and the evaluations that gave up after the 30 seconds this was took srv-2 25 to 72 minutes each,
 * where dev-hauke takes 5.
 */
export const evaluatorAbsence = "10 minutes";

/** How long an agent may stay away before the jobs it ran count as lost. */
const reconnectGrace = "5 minutes";

/**
 * How long a deploy's agent may stay away before the deploy counts as lost: a switch may cut the host off
 * for minutes, and the deploy's worker, which goes back to the previous system then, outlives that.
 */
const deployGrace = "30 minutes";

/**
 * Since when a host's deploys wait for its agent: when the agent left (`left`), or, for one the controller
 * hasn't seen since it started, the controller's start.
 */
export interface Away {
  readonly since: number;
  readonly left: boolean;
}

/**
 * Agents on other hosts (`calder agent`) that start workers for their platform. A job waits until an
 * agent of its platform has a free slot; its worker then talks to the controller like a local one.
 */
export class Agents extends Context.Service<
  Agents,
  {
    /**
     * Starts the job's worker on an agent and waits for it to exit; returns the exit code, -1 if it was
     * lost. Without `wait`, a job no agent can take right now returns -2 at once. `onPlaced` runs once an
     * agent took the job. While the job waits, the hosts of the sleepers that are away and could take it
     * are woken (`mayTake`); `onWaiting` hears what the job waits for whenever that changes, and `onLog`
     * how the wakes go. An `evaluation` job goes to an agent of any platform that evaluates
     * (`takesEvaluation`), and only such agents take one. `onPlaced` hears the agent's name.
     */
    readonly run: (
      job: { readonly id: string; readonly token: string },
      platform: string,
      options?: {
        /** Who runs the job; trusted unless given. Only agents that run this pool's jobs take it. */
        readonly pool?: Pool;
        readonly wait?: boolean;
        readonly onPlaced?: (agent: string) => Effect.Effect<void>;
        readonly evaluation?: boolean;
        /**
         * An evaluation nobody waits for: it runs only while no other evaluation waits for an agent, and
         * an evaluation that would wait for it, or a hold on its host, stops it. It then exits like a
         * stopped job.
         */
        readonly background?: boolean;
        /** Gives up with -2 once no agent that evaluates ran a job for this long without taking this one. */
        readonly within?: Duration.Input;
        readonly onWaiting?: (reason: string) => Effect.Effect<void>;
        readonly onLog?: (text: string) => Effect.Effect<void>;
        /** Other platforms whose agents may take the job too; portable-only agents go first, then agents of `platform`. */
        readonly also?: ReadonlyArray<string>;
        /**
         * Hears the agent that takes the job before that agent hears of it, so the job's spec can still
         * name the agent's system and the job's slot there before its worker reads it.
         */
        readonly assigned?: (agent: Assigned) => void;
        /**
         * The directory within the agent's workspaces whose slots the job takes one of, such as
         * `pr/t3code`: the lowest `slot-<i>` that none of that agent's placed jobs holds. Each agent
         * numbers its own, so its slots stay below its `slots`, and its jobs land in the slots that ran
         * last, which its retention keeps.
         */
        readonly workspaces?: string;
        /**
         * A deploy of this host: only the agent that deploys it takes the job, without a slot, and while
         * that agent is away the job waits without waking its host.
         */
        readonly host?: string;
        /**
         * Bytes the job is expected to hold at most: an agent with `memory` takes it only while that fits
         * beside its running jobs' (`reservation`). Null for a step without a recorded peak. For an
         * evaluation, what one evaluator is: it gets in with room for one, and may run more only where the
         * agent has room no other job waits for (`evaluatorsOn`).
         */
        readonly memory?: number | null;
        /** The most evaluators the evaluation can use at once; one unless given. */
        readonly evaluators?: number;
        /** Agents that go first among those that may take it, such as the one with its prepared workspace. */
        readonly prefer?: ReadonlyArray<string>;
        /** How it goes among the waiting jobs, as a claim in the controller's pools; as if expected to take no time otherwise. */
        readonly rank?: Slots.Rank;
        /** A build of this derivation: only an agent of `platform` that builds takes it, in a build slot. */
        readonly build?: string;
        /** Hosts a sandboxed job reaches beside the controller's allowlist (EgressPolicy `reach`). */
        readonly reach?: ReadonlyArray<string>;
        /** The job gets no secret. One that doesn't say so counts as getting one. */
        readonly secretless?: boolean;
        /**
         * Records where the job goes before its agent hears of it (Jobs' journal), so a controller that dies
         * once the worker runs knows it and takes it over (`adopt`).
         */
        readonly placing?: (placement: Placement) => Effect.Effect<void>;
        /**
         * Completes once the job is no longer wanted: one that still waits gives up with -2, and one an
         * agent took meanwhile runs.
         */
        readonly withdraw?: Effect.Effect<void>;
      },
    ) => Effect.Effect<number>;
    /**
     * Takes over a worker an earlier controller placed: the agent's report of it is known when the agent
     * connects, and its job holds what it held there. Returns what waits for the worker to exit, as `run`
     * does; it counts as lost if its agent stays away as long as a connected one may (`reconnectGrace`, or
     * `deployGrace` for a deploy), from now.
     */
    readonly adopt: (job: string, placement: Placement) => Effect.Effect<Effect.Effect<number>>;
    /**
     * Holds `bytes` of an agent's `memory` until the scope closes, for work outside its jobs that runs on
     * its host, such as a build Nix sends there: the agent takes only jobs that fit beside it. Waits until
     * it fits beside the agent's running jobs and earlier holds; while it waits, the agent takes no job
     * that would leave too little for it. Like a job's reservation, it is at most all of the agent's
     * memory, and an agent without `memory` grants it at once. Then it waits for the evaluations of the
     * agents on the same host that evaluate to end, and they start none until it is released: one may
     * hold more than it reserved, and another agent's isn't in this agent's memory at all. `running`
     * takes it at once, fitting or not, for work that already runs, such as a build the controller
     * adopted after a restart.
     * `onWaiting` hears what it waits for whenever that changes, `label` names it to others that wait.
     */
    readonly hold: (
      agent: string,
      bytes: number,
      options?: {
        readonly label?: string;
        /** A new Nix build assigned to this host by the controller's Nix daemon. */
        readonly build?: Slots.BuildReservation;
        readonly running?: boolean;
        readonly onWaiting?: (reason: string) => Effect.Effect<void>;
      },
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly stop: (job: string) => Effect.Effect<void>;
    /**
     * The agent's orders while it works on `socket`, the client id Effect RPC gave the connection its call
     * came on: refused while it works on a newer one. Called as the call arrives, as `system` is.
     */
    readonly connect: (
      auth: { readonly token: string; readonly name: string },
      agent: {
        readonly platform: string;
        readonly slots: number;
        readonly running: ReadonlyArray<string>;
        readonly build: string;
        readonly compatibility: number;
        readonly evaluator?: boolean;
        readonly evaluates?: boolean;
        readonly portableOnly?: boolean;
        readonly reachesHosts?: boolean;
        readonly pools?: ReadonlyArray<Pool>;
        readonly deploys?: string | null;
        readonly system?: HostSystem | null;
        readonly records?: boolean;
        readonly memory?: number | null;
        readonly each?: number | null;
        readonly host?: string | null;
        readonly headroom?: number | null;
        readonly reach?: number | null;
        readonly room?: HostMemory.Live | null;
        readonly builds?: number;
        readonly extraBuildMemory?: number | null;
        readonly evaluations?: number;
        readonly refusing?: string | null;
        readonly refusingBuilds?: string | null;
        readonly allowsReservedBuilds?: boolean;
      },
      socket: number,
    ) => Stream.Stream<AgentOrder, Unauthorized>;
    readonly exited: (
      auth: { readonly token: string; readonly name: string },
      job: string,
      code: number,
    ) => Effect.Effect<void, Unauthorized>;
    /**
     * What the host a connected agent deploys runs and boots now, which `report` records if it came on the
     * socket the agent works on, while that registration lasts. Called as the call arrives, before its
     * effect runs, since the RPC server runs each call's effect beside the socket's others: the arrival
     * order and the registration then are what its reports count by.
     */
    readonly system: (
      auth: { readonly token: string; readonly name: string },
      system: HostSystem | null,
      socket: number,
    ) => Effect.Effect<void, Unauthorized>;
    /** `refusing` says why the agent's host admits no job now (takes only deploys); `refusingBuilds` why it skips new builds. */
    readonly offer: (
      auth: { readonly token: string; readonly name: string },
      slots: number,
      room?: HostMemory.Live | null,
      refusing?: string | null,
      refusingBuilds?: string | null,
      allowsReservedBuilds?: boolean,
    ) => Effect.Effect<void, Unauthorized>;
    readonly usage: () => ReadonlyArray<AgentUsage>;
    /** The reservations of the connected agents that count memory. */
    readonly reservations: Effect.Effect<ReadonlyArray<Reservations>>;
    /** How many of the project's jobs take slots of agents of `platforms` now, for queues that spill to agents (Slots `spill`). */
    readonly load: (project: string, ...platforms: ReadonlyArray<string>) => number;
    /**
     * Whether an evaluation of `pool` would wait for an agent (`run` with `evaluation`): one with the
     * controller's compatibility that takes its evaluations is connected, or the last one that evaluates
     * left, or the controller started (`started`), less than `evaluatorAbsence` ago.
     */
    readonly evaluating: (pool: Pool) => Effect.Effect<boolean>;
    /** The agent that took the job, until its worker exited or was lost. */
    readonly agentOf: (job: string) => string | undefined;
    /**
     * Since when the deploys of `host` wait for an agent that is away, as a sleeping laptop's do, or null:
     * no agent that deploys the host is connected or `graced`, and the controller started longer than
     * `reconnectGrace` ago, since agents connect only after it. A deploy its agent took counts as away too
     * then, as in `/idle` (Idle.ts `away`).
     */
    readonly awaySince: (host: string) => Effect.Effect<Away | null>;
    /** How many builds of `platform` in `pool` wait for an agent that builds (`run`'s `build`). */
    readonly waitingBuilds: (platform: string, pool: Pool) => number;
    /**
     * Wakes the hosts of the sleepers that are away and could take a job of `kind`, as a job waiting for
     * an agent does, for work that waits here but an agent could take (Runs `spill`).
     */
    readonly rouse: (kind: Kind) => Effect.Effect<void>;
  }
>()("calder/controller/Agents") {}

/** How often the controller looks for an agent that has to switch to its Calder (`turnOver`). */
const turnEvery = "10 seconds";

/** How long an agent takes no new jobs at most to switch to the controller's Calder. */
const turnWithin = "1 hour";

/** When one that didn't is asked again: a long job may have kept it, or its build wasn't published yet. */
const turnAgain = "2 hours";

/** How long of `turnWithin` it may run none without having switched: it looks every 30 seconds, and fetches the build first. */
const switchWithin = "10 minutes";

/**
 * Agents authenticate with their own token, `agentToken` of their name under `key`; without a key, no
 * agent may connect. `version` is the controller's compatibility, and `sleepers` are the agents whose
 * hosts it wakes for waiting jobs.
 * Sandboxed pools' jobs carry `egress`, the allowlist their agent's egress proxy enforces; without one
 * it lets nothing out.
 */
export const make = (
  key: string | null,
  version: number = compatibility,
  sleepers: ReadonlyArray<Sleeper> = [],
  egress: EgressPolicy | null = null,
  /** The agent that deploys each host (Config `agents.deploys`): only it gets the host's deploys. */
  deployers: Readonly<Record<string, string>> = {},
  /** Records what the agent that deploys a host reported of its system on connecting (Hosts `report`). */
  report: (state: Hosts.Report) => Effect.Effect<void> = () => Effect.void,
  /** Where the jobs and holds that wait for an agent count. */
  tracker: Waits.Tracker = Waits.make(),
): Agents["Service"] & {
  /**
   * The controller started: evaluations wait for agents that evaluate for `evaluatorAbsence`, as after the
   * last one left. A restart re-drives the runs before any agent can connect, and on 4 Dec it sent every
   * waiting fleet evaluation to the controller's own slot.
   */
  readonly started: Effect.Effect<void>;
  /**
   * Has the agents on another build than `build`, the controller's, switch to it one at a time (`turning`).
   * Called every `turnEvery`.
   */
  readonly turnOver: (build: string) => Effect.Effect<void>;
} => {
  const connections = new Map<string, Connection>();
  const placed = new Map<string, Placed>();

  /**
   * The agent that finishes its jobs to switch to the controller's Calder: it takes no new ones but its host's
   * deploys, and restarts onto that build once it is idle (nix/modules/agent-follow.nix), which one that
   * always has jobs never was. It counts as a busy one, so a job only it has room for waits for it.
   */
  let turning: {
    readonly agent: string;
    /** The build it runs until then. */
    readonly build: string;
    readonly at: number;
    /** Since when it runs no job. */
    idle: number | null;
  } | null = null;

  /** When each agent didn't switch in time, which is asked again after `turnAgain`. */
  const stayed = new Map<string, number>();
  const waiters: Array<Waiter> = [];
  /** Granted and waiting holds, in the order they asked. */
  const holds: Array<Hold> = [];
  /** Counts the waiters and holds as they ask (`order`). */
  let asked = 0;

  /** When the hold was granted, or null while it waits. */
  const since = (h: Hold) => (typeof h.state === "object" ? h.state.since : null);

  const diskWait = (h: Hold) => {
    if (!h.build || since(h) !== null) return null;
    const known = seen.get(h.agent);

    if (known === undefined || known.refusingBuilds === null) return null;

    return known.refusing === null && known.allowsReservedBuilds ? null : known.refusingBuilds;
  };

  const wakes = new Map<string, Wake>();
  /** When each agent last disconnected. */
  const leftAt = new Map<string, number>();
  // Agents that left less than `reconnectGrace` ago, which still count as `holders`.
  const graced = new Set<string>();
  // Bumped on every connect, so a grace timer knows whether its agent came back.
  const generations = new Map<string, number>();
  const newestSocket = new Map<string, number>();
  let arrivals = 0;

  const lastRecorded = new Map<
    string,
    { readonly registration: Connection; readonly at: number }
  >();

  const recording = Semaphore.makeUnsafe(1);

  const arrivedBeforeLastRecorded = (name: string, registration: Connection, at: number) => {
    const last = lastRecorded.get(name);

    return last?.registration === registration && last.at > at;
  };

  const recordUnlessSuperseded = (
    name: string,
    registration: Connection,
    at: number,
    system: HostSystem | null,
  ) =>
    recording.withPermits(1)(
      Effect.gen(function* () {
        if (
          connections.get(name) !== registration ||
          registration.deploys === null ||
          arrivedBeforeLastRecorded(name, registration, at)
        )
          return;
        lastRecorded.set(name, { registration, at });
        yield* report({
          host: registration.deploys,
          agent: name,
          system,
          reportedAt: yield* Clock.currentTimeMillis,
        });
      }),
    );

  // Every agent seen since start, so a missing one stays visible.
  const seen = new Map<
    string,
    {
      readonly platform: string;
      slots: number;
      readonly build: string;
      readonly compatibility: number;
      readonly evaluator: boolean;
      readonly evaluates: boolean;
      readonly portableOnly: boolean;
      readonly reachesHosts: boolean;
      readonly pools: ReadonlyArray<Pool>;
      readonly deploys: string | null;
      readonly memory: number | null;
      readonly each: number | null;
      readonly host: string | null;
      readonly live: boolean;
      readonly builds: number;
      readonly evaluations: number;
      refusing: string | null;
      refusingBuilds: string | null;
      allowsReservedBuilds: boolean;
    }
  >();

  // Compared by their hashes, so how long it takes tells nothing of the token.
  const check = (auth: { readonly token: string; readonly name: string }) =>
    key !== null && sha256(auth.token) === sha256(agentToken(key, auth.name))
      ? Effect.void
      : Effect.fail(Unauthorized.make({ reason: "wrong agent token" }));

  /** Whether an agent takes evaluations: only those, or beside its other jobs. */
  const evaluates = (a: { readonly evaluator: boolean; readonly evaluates: boolean }) =>
    a.evaluator || a.evaluates;

  /**
   * Whether the agent takes an evaluation of `pool`. One that starts each job in its pool's unit takes the
   * pools it runs, a pull request's in its sandbox: the flake is the pull request's code, which can read
   * whatever its user can and copy it into the store. An evaluator agent runs every job as its own user,
   * whose credentials include the store's key, so it takes only those of pools that aren't sandboxed.
   */
  const takesEvaluation = (c: Pick<Connection, "evaluator" | "evaluates" | "pools">, pool: Pool) =>
    c.evaluator ? !sandboxed(pool) : c.evaluates && c.pools.includes(pool);

  /**
   * The connections of agents that evaluate, with the controller's compatibility; with `pool`, those that
   * take its evaluations, so one that never would neither keeps an evaluation waiting nor counts as its
   * progress.
   */
  const evaluators = (pool?: Pool) =>
    [...connections.values()].filter(
      (c) =>
        evaluates(c) &&
        c.compatibility === version &&
        c.refusing === null &&
        (pool === undefined || takesEvaluation(c, pool)),
    );

  const evaluatorConnected = (pool?: Pool) => evaluators(pool).length > 0;

  /** When the controller started: evaluations wait for agents for `evaluatorAbsence` after it. */
  let startedAt: number | null = null;

  /**
   * Agents that evaluated and left, such as by a dropped connection or a restart onto another Calder, with
   * when and what they took, until they come back.
   */
  const departed = new Map<
    string,
    Pick<Connection, "evaluator" | "evaluates" | "pools"> & { readonly at: number }
  >();

  /**
   * Whether an agent that takes `pool`'s evaluations, or any agent that evaluates without one, is
   * connected, or one left or the controller started less than `evaluatorAbsence` ago.
   */
  const evaluatorAround = (now: number, pool?: Pool) => {
    const recent = (at: number | null) =>
      at !== null && now - at < Duration.toMillis(evaluatorAbsence);

    return (
      evaluatorConnected(pool) ||
      recent(startedAt) ||
      [...departed.values()].some(
        (d) => recent(d.at) && (pool === undefined || takesEvaluation(d, pool)),
      )
    );
  };

  /**
   * An agent that evaluates left at `now`, or the controller started: the evaluations waiting for one give
   * up once none of those that take theirs came back within `evaluatorAbsence`, not at the first dropped
   * connection, since dev-hauke's reconnects within seconds.
   */
  const evaluatorGone = (
    now: number,
    agent?: { readonly name: string } & Pick<Connection, "evaluator" | "evaluates" | "pools">,
  ) =>
    Effect.gen(function* () {
      if (agent === undefined) startedAt = now;
      else
        departed.set(agent.name, {
          at: now,
          evaluator: agent.evaluator,
          evaluates: agent.evaluates,
          pools: agent.pools,
        });

      yield* Effect.sleep(evaluatorAbsence).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const later = yield* Clock.currentTimeMillis;

            for (const w of waiters.filter((w) => w.evaluation && !evaluatorAround(later, w.pool)))
              yield* Deferred.succeed(w.abandoned, undefined);
          }),
        ),
        Effect.forkDetach,
      );
    });

  /**
   * Whether a connected agent that evaluates runs a job, so the evaluations waiting for it make progress:
   * one that the agent took less than `evaluationCap` ago and that isn't being stopped, a task too, whose
   * end leaves room for an evaluation. A hung evaluation would otherwise keep every waiting one from the
   * controller until its worker's limit. A hold on its host counts for `holdCap` from when it was granted:
   * the build that holds it frees the agent again.
   */
  const evaluatorBusy = (now: number, pool: Pool) =>
    [...connections.values()].some((c) => {
      const jobs = on(c.name);

      return (
        takesEvaluation(c, pool) &&
        c.compatibility === version &&
        c.refusing === null &&
        !jobs.some((p) => p.stopping) &&
        // One that switches takes evaluations again within minutes (`switchWithin`).
        ((turning?.agent === c.name && jobs.length === 0) ||
          jobs.some((p) => now - p.at < Duration.toMillis(evaluationCap)) ||
          holds.some((h) => {
            const at = since(h);

            return (
              at !== null &&
              now - at < Duration.toMillis(holdCap) &&
              evaluatorsBeside(h.agent).includes(c.name)
            );
          }))
      );
    });

  /**
   * The agents on the agent's host that evaluate, by the hostnames they announce, the agent itself among
   * them. Their evaluations share the host's memory with the agent's jobs and its holds. An agent not seen
   * since the start may be on any host, such as the one of a build adopted at the start.
   */
  const evaluatorsBeside = (agent: string) => {
    const known = seen.get(agent);
    const host = known === undefined ? undefined : known.host;

    return host === null
      ? []
      : [...seen]
          .filter(([, a]) => evaluates(a) && (host === undefined || a.host === host))
          .map(([name]) => name);
  };

  /**
   * Those of `evaluatorsBeside` whose evaluations never run beside the agent's holds, since nothing counts
   * both: an evaluator agent's are in memory the agent doesn't count, and any may hold more than it reserved.
   * An agent that says its host's memory counts its own evaluations' whole grants beside its holds
   * (`jobsRest`), so there memory alone decides.
   */
  const evaluatorsApart = (agent: string) =>
    evaluatorsBeside(agent).filter((name) => name !== agent || seen.get(agent)?.live !== true);

  /**
   * The holds that keep an evaluation that asked at `order` from an agent that evaluates, however much memory
   * is free (`evaluatorsApart`): the granted ones, and those that asked before it and wait only for the
   * evaluations there.
   */
  const holdsBack = (evaluator: string, order: number) =>
    holds.filter(
      (h) =>
        (since(h) !== null || (h.state === "draining" && h.order < order)) &&
        evaluatorsApart(h.agent).includes(evaluator),
    );

  /** An agent whose background evaluations `on` leaves out, to see whether a job would fit without them. */
  let without: string | null = null;

  const on = (agent: string) =>
    [...placed.values()].filter((p) => p.agent === agent && !(p.background && without === agent));

  /** Whether it takes a slot of its agent: all but deploys and the builds in `builds`. */
  const takesSlot = (p: Placed) => !p.deploy && (!p.build || p.reserves > 0);

  /** The jobs that take the agent's slots. */
  const slotted = (agent: string) => on(agent).filter(takesSlot);

  /** Those in its `slots`, so without evaluations where they have slots of their own. */
  const inSlots = (c: Pick<Connection, "name" | "evaluations">) =>
    slotted(c.name).filter((p) => c.evaluations === 0 || !p.evaluation);

  /**
   * How many evaluations, or other jobs, the agent has slots free for. An evaluation holds memory for minutes and
   * one or two cores: on 25 Dec three of them held three of dev-hauke's four slots at 13 of 24 load, while steps of
   * seconds waited for 26 minutes.
   */
  const slotsLeft = (
    c: Pick<Connection, "name" | "slots" | "evaluations">,
    evaluation: boolean,
  ) => {
    // One that offers no slots takes no evaluations either, as while its host's memory gate closes it.
    if (!evaluation || c.evaluations === 0 || c.slots === 0) return c.slots - inSlots(c).length;

    return c.evaluations - (slotted(c.name).length - inSlots(c).length);
  };

  /**
   * The lowest slot in `dir` that none of the agent's placed jobs holds, a stopping one's included, whose
   * worker may still write to it.
   */
  const slotOn = (agent: string, dir: string) => {
    const held = new Set(
      [...placed.values()].filter((p) => p.agent === agent).map((p) => p.workspace),
    );

    let i = 0;

    while (held.has(`${dir}/slot-${i}`)) i++;

    return `${dir}/slot-${i}`;
  };

  /**
   * How many of the project's jobs take slots of agents of `platforms`, evaluations aside, which agents that
   * evaluate take: the fewer, the sooner its next job goes.
   */
  const load = (project: string, ...platforms: ReadonlyArray<string>) =>
    [...placed.values()].filter(
      (p) =>
        p.project === project &&
        takesSlot(p) &&
        !p.evaluation &&
        platforms.includes(seen.get(p.agent)?.platform ?? ""),
    ).length;

  /**
   * The waiters in the order agents take them (Slots `fairly`), of the `foremost` runs' evaluations before all
   * others (`ahead`), since their builds wait for them and they take minutes, and background evaluations
   * last. Each is picked once those before it were placed or not, so a project's share counts the jobs placed
   * just now. Host deploys, builds and the rest each have an order of their own.
   */
  function* inTurn(list: ReadonlyArray<Waiter>, at: number) {
    // Each shares neither slots nor memory with the others.
    for (const left of [
      list.filter((w) => w.host !== null),
      list.filter((w) => w.host === null && w.build !== null),
      list.filter((w) => w.host === null && w.build === null),
    ])
      while (left.length > 0) {
        const urgent = left.filter((w) => !w.background);
        const claims = Slots.foremost(urgent.length > 0 ? urgent : left);
        const ahead = claims.filter((w) => w.ahead);
        const from = ahead.length > 0 ? ahead : claims;

        // A project's share counts on the agents a job may go to only: jobs of other platforms take other slots.
        const w = Slots.fairly(from, at, (w) => load(w.project, w.platform, ...w.also))!;
        left.splice(left.indexOf(w), 1);
        yield w;
      }
  }

  /** All waiters in turn, then the builds among them that found no build slot, which may run as jobs (`takesExtra`). */
  function* turns(at: number) {
    for (const waiter of inTurn(waiters, at)) yield { waiter, extra: false };

    if (![...connections.values()].some((c) => c.extraBuildMemory !== null)) return;
    const builds = waiters.filter((w) => w.build !== null);

    for (const waiter of inTurn(builds, at)) yield { waiter, extra: true };
  }

  /** The builds the agent runs in its build slots, or with `extra`, as jobs. */
  const building = (agent: string, extra = false) =>
    on(agent).filter((p) => p.build && takesSlot(p) === extra).length;

  /**
   * Whether an agent that takes the build is connected, or away for less than `reconnectGrace`: once none
   * is, the build stops waiting, and the controller builds it itself.
   */
  const buildable = (w: Kind) =>
    [...seen].some(
      ([name, a]) =>
        (connections.has(name) || graced.has(name)) &&
        a.compatibility === version &&
        runsKind(a, w),
    );

  /** Gives back the waiting builds that no agent takes any more (`buildable`). */
  const unbuildable = Effect.suspend(() =>
    Effect.forEach(
      waiters.filter((w) => w.build !== null && !buildable(w)),
      (w) => Deferred.succeed(w.abandoned, undefined),
      { discard: true },
    ),
  );

  /** Tells the job's agent to stop its worker; the agent takes no new job until it reports the worker gone. */
  const stopJob = (job: string, p: Placed) => {
    p.stopping = true;
    const agent = connections.get(p.agent);

    if (agent !== undefined) Queue.offerUnsafe(agent.orders, { _tag: "Stop", job });
  };

  /** Stops the background evaluations (Waiter `background`) on `agents`, for work that would wait for them. */
  const preempt = (agents: ReadonlyArray<string>) => {
    for (const [job, p] of placed)
      if (p.background && !p.stopping && agents.includes(p.agent)) stopJob(job, p);
  };

  /**
   * Bytes a hold takes of its agent's `memory` as the agent says it is now: like a job's reservation, at
   * most all of it, none of an agent without `memory`, and all it asked of one not seen since the start.
   */
  const holdSize = (h: Hold) => {
    if (h.state === "disk" || diskWait(h) !== null) return 0;
    const known = seen.get(h.agent);

    return known === undefined || known.live
      ? h.bytes
      : known.memory === null
        ? 0
        : Math.min(known.memory, h.bytes);
  };

  /** Bytes of the agent's holds that hold their memory, or with `held` false, of those that wait. */
  const holding = (agent: string, held: boolean) =>
    holds.reduce(
      (sum, h) => sum + (h.agent === agent && (since(h) !== null) === held ? holdSize(h) : 0),
      0,
    );

  /** Bytes of the agent's `memory` its running jobs hold places for. */
  const jobsReserved = (agent: string) => slotted(agent).reduce((sum, p) => sum + p.reserves, 0);

  /**
   * Bytes the agent's running jobs may still take of its host's memory as `sample` says it (HostMemory
   * `rest`). While the agent has a hold, granted or waiting, an evaluation counts with its whole grant: the
   * drill's VMs lock their memory, so nothing gives way to an evaluation that outgrows what it was expected
   * to hold (fleet-751).
   */
  const jobsRest = (agent: string, sample: HostMemory.Live) => {
    const jobs = new Set(slotted(agent));
    const beside = holding(agent, true) + awaited(agent) > 0;

    const takes = (p: Placed) =>
      beside && p.evaluation
        ? Math.max(
            p.reserves,
            p.grant ?? Evaluators.most(Number.POSITIVE_INFINITY) * Evaluators.memory,
          )
        : p.reserves;

    return [...placed].reduce(
      (sum, [job, p]) => sum + (jobs.has(p) ? HostMemory.rest(sample, job, takes(p)) : 0),
      0,
    );
  };

  /** Bytes of the agent's `memory` its running jobs and granted holds hold places for. */
  const reserved = (agent: string) => jobsReserved(agent) + holding(agent, true);

  /**
   * Bytes the holds that wait for the agent will take, which no job may take from them meanwhile; for an
   * evaluation that asked at `before`, only those that asked first, since a hold waits for the evaluations
   * that asked before it (`grantHolds`).
   */
  const awaited = (agent: string, before = Number.POSITIVE_INFINITY) =>
    holds.reduce(
      (sum, h) =>
        sum + (h.agent === agent && since(h) === null && h.order < before ? holdSize(h) : 0),
      0,
    );

  /** Whether the agent runs the waiter's kind of job at all, busy or not. */
  const runsKind = (
    c: Pick<
      Connection,
      "evaluator" | "evaluates" | "pools" | "portableOnly" | "reachesHosts" | "platform" | "builds"
    >,
    waiter: Kind,
  ): boolean =>
    waiter.evaluation
      ? takesEvaluation(c, waiter.pool)
      : // Nix builds it on the agent's host, which has to be of its system.
        waiter.build !== null
        ? !c.evaluator &&
          c.builds > 0 &&
          c.platform === waiter.platform &&
          c.pools.includes(waiter.pool)
        : !c.evaluator &&
          c.pools.includes(waiter.pool) &&
          (waiter.reach.length === 0 || c.reachesHosts) &&
          (c.portableOnly
            ? waiter.also.includes(c.platform) ||
              (c.platform === waiter.platform && (waiter.secretless || outgrows(waiter)))
            : [waiter.platform, ...waiter.also].includes(c.platform));

  /**
   * Whether the waiter's expected peak is larger than the `memory` of every plain agent seen that offers
   * slots and runs its kind of job on its own platform, while there is one: an agent that takes only other
   * systems' tasks then takes it too, and must have what the job needs. Otherwise it runs alone on a smaller agent, beside what else its host runs: Play's
   * 9.7 GiB on the tower's 5.5 GiB, beside T3's agents and the pool's emulators, swapped at load 35 to 47
   * (12 Dec).
   */
  const outgrows = (waiter: Kind) => {
    const own = [...seen.values()].filter(
      (a) => !a.portableOnly && a.slots > 0 && a.compatibility === version && runsKind(a, waiter),
    );

    return (
      own.length > 0 &&
      own.every((a) => a.memory !== null && waiter.memory !== null && waiter.memory > a.memory)
    );
  };

  /**
   * Agents that hold the whole of the waiter's expected peak (`holdsWhole`), any of its kind for a job
   * without one: of its kind and version, offering slots, and connected or away for less than
   * `reconnectGrace`, as agents are for a few seconds many times an hour. While there is one, the job runs
   * on no smaller agent. An evaluation runs on a smaller one too: its evaluators start over within the
   * agent's memory instead of swapping, slower but no worse for the jobs beside it (Resolve.ts `evaluate`).
   */
  const holders = (w: Kind) => ofKind(w, true);

  /** The agents `holders` names, also those that don't hold all of the waiter with `whole` false. */
  const ofKind = (w: Kind, whole: boolean) =>
    w.host !== null || w.evaluation || w.build !== null
      ? []
      : [...seen]
          .filter(
            ([name, a]) =>
              (connections.has(name) || graced.has(name)) &&
              a.compatibility === version &&
              a.slots > 0 &&
              a.refusing === null &&
              runsKind(a, w) &&
              (!whole || holdsWhole(a, w.memory)),
          )
          .map(([name]) => name);

  /**
   * The agent the job goes to first among `cs`: one it prefers, such as the one that holds its prepared
   * workspace, then one that takes only other systems' tasks, since most other jobs can't use its slot, then
   * one of the job's own platform. Only where no plain agent takes a task of its own platform does it go to
   * one that otherwise takes other systems', prepared workspace or not.
   */
  const pick = (cs: ReadonlyArray<Connection>, w: Waiter) => {
    if (w.evaluation) return pickEvaluator(cs, w);

    const plain = cs.filter(
      (c) => !c.portableOnly || w.build !== null || w.also.includes(c.platform),
    );

    const from = plain.length > 0 ? plain : cs;

    return (
      from.find((c) => w.prefer.includes(c.name)) ??
      from.find((c) => c.portableOnly) ??
      from.find((c) => c.platform === w.platform) ??
      from[0]
    );
  };

  /**
   * The agent an evaluation goes to first among `cs`: one with room for the whole of what it is expected to
   * hold, so its evaluators start over less often, then an evaluator agent, which takes nothing else, then a
   * Linux one, whose evaluations record what they read (Resolve.ts `recorder`).
   */
  const pickEvaluator = (cs: ReadonlyArray<Connection>, w: Waiter) => {
    const whole = cs.filter((c) => holdsWhole(c, w.memory));
    const from = whole.length > 0 ? whole : cs;

    return (
      from.find((c) => c.evaluator) ?? from.find((c) => c.platform.endsWith("-linux")) ?? from[0]
    );
  };

  /** What of a waiter decides the room it needs. */
  type Asking = Pick<Waiter, "evaluation" | "background" | "memory" | "order">;

  /** Room an agent keeps for a job that waits for it (`drainFor`). */
  interface Drain {
    readonly job: string;
    readonly bytes: number;
  }

  /** By agent. */
  type Drains = ReadonlyMap<string, Drain>;

  /**
   * The room a job that no agent takes keeps on one of its `holders`, against the jobs that queued after
   * it: otherwise those, small enough for the leftover room, keep every holder from ever having room for
   * all of it. A job no agent holds whole keeps it on the agent of its kind with the most room, where it
   * runs alone once that agent's jobs end: otherwise it waits for a moment that agent runs nothing, which a
   * busy one never has (a cold Play build of 5.7 GiB beside the tower's 5.5 GiB reach, 11 Dec). Only the
   * first such job in turn keeps any, and those of a default branch's push (`keep`). An evaluation keeps it on
   * an agent that evaluates and has memory, the one with the most room left of those it fits whole first:
   * tasks, which come and go all the time, would otherwise keep a fleet evaluation's 5 GiB from ever coming
   * free, and everything else in its run waits for it. It keeps none where all of the agent's own evaluation slots
   * are taken, since the one that frees its slot frees its room as well: until 25 Dec it did, and the large job
   * behind it kept none and waited 90 minutes on dev-hauke while small ones passed it. A background one's slot
   * counts as free, since that stops once the room kept is enough.
   */
  const drainFor = (
    w: Waiter,
    drains: Drains,
  ): { readonly agent: string; readonly drain: Drain } | null => {
    // Not where a hold waits, for an evaluation one that asked first: the hold may wait for an older
    // evaluation (`evaluationBefore`), which the drain would keep off the agent.
    const free = (c: Connection) =>
      (c.memory !== null || c.live !== null) &&
      turning?.agent !== c.name &&
      !drains.has(c.name) &&
      awaited(c.name, w.evaluation ? w.order : Number.POSITIVE_INFINITY) === 0;

    const freeOf = (names: ReadonlyArray<string>) =>
      names.flatMap((name) => connections.get(name) ?? []).filter(free);

    const agent = w.evaluation
      ? roomiest(
          [...connections.values()].filter(
            (c) =>
              runsKind(c, w) &&
              c.compatibility === version &&
              c.slots > 0 &&
              (c.evaluations === 0 ||
                slotted(c.name).filter((p) => p.evaluation && !p.background).length <
                  c.evaluations) &&
              c.refusing === null &&
              holdsBack(c.name, w.order).length === 0 &&
              free(c),
          ),
          w,
        )
      : holders(w).length > 0
        ? pick(freeOf(holders(w)), w)
        : roomiest(freeOf(ofKind(w, false)), w);

    return agent === undefined
      ? null
      : { agent: agent.name, drain: { job: w.job.id, bytes: need(agent, w) } };
  };

  /**
   * The agent among `cs` with the most memory its jobs and holds leave, of those it fits whole first; the
   * holds that asked after the evaluation don't count, since it goes before them (`awaited`).
   */
  const roomiest = (cs: ReadonlyArray<Connection>, w: Waiter) => {
    const room = (c: Connection) => (c.memory ?? 0) - reserved(c.name) - awaited(c.name, w.order);
    const whole = cs.filter((c) => holdsWhole(c, w.memory));

    return (whole.length > 0 ? whole : cs).reduce<Connection | undefined>(
      (most, c) => (most === undefined || room(c) > room(most) ? c : most),
      undefined,
    );
  };

  /** Bytes a job expected to hold `expected` reserves on the agent (`reservation`). */
  const reserve = (c: Connection, expected: number | null) =>
    reservation({ ...c, live: c.live !== null }, expected);

  /** Bytes the agent's holds keep from a waiter: the granted ones, and the waiting ones (`awaited`). */
  const heldFrom = (c: Connection, w: Asking) =>
    holding(c.name, true) +
    awaited(
      c.name,
      // A background evaluation leaves every hold its room: a hold short of room stops it (`grantHolds`).
      w.evaluation && !w.background ? w.order : Number.POSITIVE_INFINITY,
    );

  /**
   * Bytes the waiter needs on the agent: what it reserves, or for an evaluation beside a hold, on an agent
   * that says its host's memory, at least all one evaluator may take (`jobsRest`).
   */
  const need = (c: Connection, w: Asking) =>
    Math.max(
      reserve(c, w.memory),
      w.evaluation && c.live !== null && heldFrom(c, w) > 0 ? Evaluators.memory : 0,
    );

  /** When the controller last looked at the clock, for how old an agent's host memory is (`sampleOf`). */
  let clock = 0;

  /** Whether the agent runs work it admitted: a job in its slots or a granted hold. */
  const busy = (c: Connection) =>
    slotted(c.name).length > 0 || holds.some((h) => h.agent === c.name && since(h) !== null);

  /** The agent's host's memory as it last said it, while that is recent enough (HostMemory `freshFor`). */
  const sampleOf = (c: Connection, now = clock) =>
    c.live === null || c.live.sample === null || now - c.live.at > HostMemory.freshFor
      ? null
      : c.live.sample;

  /**
   * Whether work of `bytes` may start on the agent, which has `memory`, beside its jobs and `kept`: what its
   * granted holds, and for a job its waiting holds and drain, keep. An agent that doesn't say its host's
   * memory fills its `memory`. One that does takes the first work while it runs none and nothing else waits
   * for it (`first`), whatever its host holds, so CI always moves; beside other work, only while its host's
   * memory, said recently, has room for all of it and for what its jobs may still take.
   */
  const admitsOn = (c: Connection, kept: number, bytes: number, first: boolean) => {
    if (c.live === null) return jobsReserved(c.name) + kept + bytes <= c.memory!;

    if (first && !busy(c)) return true;
    const sample = sampleOf(c);

    return sample !== null && HostMemory.admits(sample, jobsRest(c.name, sample) + kept, bytes);
  };

  /** Whether the waiter fits beside the agent's running jobs, holds and drain. */
  const fits = (c: Connection, w: Asking, drains: Drains) => {
    if (c.memory === null && c.live === null) return true;
    const kept = heldFrom(c, w) + (drains.get(c.name)?.bytes ?? 0);

    // Granted holds make the agent busy, so only waiting ones and the drain keep it from being the first.
    return admitsOn(c, kept, need(c, w), kept === holding(c.name, true));
  };

  /** Bytes the holds that wait for the agent and its drain keep. */
  const waitingOn = (c: Connection, drains: Drains) =>
    awaited(c.name) + (drains.get(c.name)?.bytes ?? 0);

  /** Bytes a job may still take on the agent (`fits`) beside its work, its first job aside (`firstOn`). */
  const roomOn = (c: Connection, drains: Drains) => {
    const kept = holding(c.name, true) + waitingOn(c, drains);

    if (c.live === null) return c.memory! - jobsReserved(c.name) - kept;
    const sample = sampleOf(c);

    return sample === null ? 0 : HostMemory.room(sample, jobsRest(c.name, sample) + kept);
  };

  /**
   * Whether the agent takes a build beyond `builds` now, at most as many again: as a job that needs
   * `extraBuildMemory`, but never as its first whatever its host's memory, since `builds` go on anyway. None
   * while a job waits for memory there: builds that keep coming would take what it waits for, and only the first
   * waiting job keeps room, on one agent (`keep`).
   */
  const takesExtra = (c: Connection, drains: Drains) =>
    c.extraBuildMemory !== null &&
    sampleOf(c) !== null &&
    building(c.name, true) < c.builds &&
    slotsLeft(c, false) > 0 &&
    roomOn(c, drains) >= c.extraBuildMemory &&
    !waiters.some(
      (w) =>
        w.build === null &&
        w.host === null &&
        !w.background &&
        runsKind(c, w) &&
        slotsLeft(c, w.evaluation) > 0,
    );

  /**
   * How many evaluators at once the evaluation, which the agent takes now, gets room for there. One is what
   * it needs, since a new one goes on before it outgrows its share (Resolve.ts `evaluate`). More only make it
   * faster, so they take only room for all each may hold that no waiting job could use there.
   */
  const evaluatorsOn = (c: Connection, w: Waiter, drains: Drains) =>
    waiters.some(
      (o) => o !== w && !o.background && o.host === null && o.build === null && runsKind(c, o),
    )
      ? 1
      : Math.max(1, Math.min(w.evaluators, Math.floor(roomOn(c, drains) / Evaluators.memory)));

  /** Whether the agent takes its first job whatever its size (`admitsOn`). */
  const firstOn = (c: Connection, drains: Drains) =>
    c.live !== null && !busy(c) && waitingOn(c, drains) === 0;

  /**
   * A run's evaluation (`ahead`) that asked before the hold and may run on its agent, if that says its host's
   * memory: the hold leaves it room, or holds that follow each other would keep it waiting for good. A
   * background check's takes its turn like the check's other jobs, behind the holds.
   */
  const evaluationBefore = (h: Hold) => {
    const c = connections.get(h.agent)!;

    return c.live === null || c.compatibility !== version || c.slots === 0 || c.refusing !== null
      ? undefined
      : waiters.find((w) => w.evaluation && w.ahead && w.order < h.order && runsKind(c, w));
  };

  /** Bytes a hold on an agent that says its host's memory leaves for others: granted holds and `evaluationBefore`. */
  const keptFrom = (h: Hold) =>
    holding(h.agent, true) + (evaluationBefore(h) === undefined ? 0 : Evaluators.memory);

  /**
   * Whether the hold fits beside the agent's jobs and granted holds: in its `memory`, or for an agent
   * that says its host's memory, there (`admitsOn`), beside `evaluationBefore` too.
   */
  const holdFits = (h: Hold) => {
    const c = connections.get(h.agent)!;

    return c.live === null
      ? c.memory === null || reserved(h.agent) + holdSize(h) <= c.memory
      : admitsOn(c, keptFrom(h), holdSize(h), evaluationBefore(h) === undefined);
  };

  /** What a hold waits for on an agent that says its host's memory (`holdFits`). */
  const hostReasonFor = (h: Hold) => {
    const c = connections.get(h.agent)!;
    const sample = sampleOf(c);

    return sample === null
      ? `${gib(holdSize(h))} of ${h.agent}'s host, which hasn't said its memory lately`
      : sample.pressure >= HostMemory.pressureLimit
        ? `${gib(holdSize(h))} of ${h.agent}'s host, which stalls on memory (${Math.round(sample.pressure)}%)`
        : `${gib(holdSize(h))} of ${h.agent}'s host, which has ${gib(Math.max(0, HostMemory.room(sample, jobsRest(h.agent, sample) + keptFrom(h))))} free beside its work${evaluationBefore(h) === undefined ? "" : " and an evaluation that asked first"}`;
  };

  const grant = (h: Hold, now: number) => {
    h.state = { since: now };
    Deferred.doneUnsafe(h.granted, Effect.void);
  };

  /** What a waiting hold waits for: room beside the agent's jobs and granted holds, and earlier holds. */
  const holdReason = (h: Hold, memory: number) => {
    const jobs = slotted(h.agent).length;

    const by = [
      ...holds
        .filter((o) => o.agent === h.agent && since(o) !== null && holdSize(o) > 0)
        .map((o) => o.label),
      ...(jobs === 0 ? [] : [`${jobs} ${jobs === 1 ? "job" : "jobs"}`]),
    ];

    const ahead = holds
      .slice(0, holds.indexOf(h))
      .filter((o) => o.agent === h.agent && since(o) === null);

    return [
      `${gib(holdSize(h))} of ${h.agent}'s memory: ${gib(reserved(h.agent))} of ${gib(memory)} held`,
      ...(by.length === 0 ? [] : [` by ${by.join(", ")}`]),
      ...(ahead.length === 0 ? [] : [`; after ${ahead.map((o) => o.label).join(", ")}`]),
    ].join("");
  };

  /** Grants the waiting holds that fit now, in the order they asked, and tells the others what they wait for. */
  const grantHolds = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    clock = now;
    // Agents with an earlier hold that still waits: a later one doesn't overtake it.
    const behind = new Set<string>();

    for (const h of holds.slice()) {
      if (since(h) !== null) continue;
      const c = connections.get(h.agent);
      const memory = c?.memory;
      let reason: string;

      // A build waiting for disk must leave memory and evaluations alone.
      const disk = diskWait(h);

      if (h.build && disk !== null) {
        if (h.state !== "disk" || h.told !== null) {
          h.state = "disk";
          h.told = null;
          yield* h.build.release;
          yield* h.onWaiting(`${h.agent} takes no builds: ${disk}`);
        }

        continue;
      }

      if (h.build && h.state === "disk" && !h.build.tryReserve()) {
        if (h.told === null) {
          h.told = "room on the controller after the build disk wait";
          yield* h.onWaiting(h.told);
        }

        continue;
      }

      h.state = "waiting";

      // Background evaluations on its host stop first, unless the hold fits beside them: one may hold the
      // room the hold waits for.
      if (memory !== undefined)
        preempt(holdFits(h) ? evaluatorsApart(h.agent) : evaluatorsBeside(h.agent));

      // Only a connected agent has said which workers it runs: one away for its grace lost its jobs here,
      // but their workers may still hold its memory.
      if (memory === undefined) reason = `${h.agent} to connect`;
      // A worker it runs that the controller doesn't know, or stopped, holds memory nobody counts.
      else if (on(h.agent).some((p) => p.stopping)) reason = `${h.agent} to stop a worker`;
      else if ((memory !== null || c!.live !== null) && (behind.has(h.agent) || !holdFits(h)))
        reason =
          c!.live === null || behind.has(h.agent) ? holdReason(h, memory ?? 0) : hostReasonFor(h);
      else {
        // An evaluation no memory here counts in full (`evaluatorsApart`) may take what the hold needs:
        // dev-hauke's evaluator was OOM-killed beside a rebuild drill's locked VMs (fleet-751). So the
        // hold waits for the running ones, and for those that asked first, and no later one starts
        // meanwhile. One running longer than `evaluationCap` counts as hung, as for the evaluations
        // waiting behind it. Background ones stopped above.
        const evaluators = evaluatorsApart(h.agent);

        const running = evaluators.filter((name) =>
          on(name).some(
            (p) => p.evaluation && (p.stopping || now - p.at < Duration.toMillis(evaluationCap)),
          ),
        );

        // Those that asked first wait for an agent that evaluates anywhere, so only one here that takes
        // jobs makes them likely to run here.
        const taking = evaluators.some((name) => {
          const c = connections.get(name);

          return c !== undefined && c.compatibility === version && c.slots > 0;
        });

        const first = taking
          ? waiters.filter((w) => w.evaluation && !w.background && w.order < h.order).length
          : 0;

        if (running.length === 0 && first === 0) {
          grant(h, now);
          continue;
        }

        h.state = "draining";

        const which = [
          ...running.map((name) => `${name}'s running one`),
          ...(first === 0 ? [] : [`${first} that asked first`]),
        ];

        reason = `the evaluations on ${h.agent}'s host to end: ${which.join(", ")}`;
      }

      behind.add(h.agent);

      if (h.told !== reason) {
        h.told = reason;
        yield* h.onWaiting(reason);
      }
    }
  });

  const takes = (
    c: Connection,
    waiter: Pick<
      Waiter,
      | "platform"
      | "also"
      | "evaluation"
      | "background"
      | "pool"
      | "host"
      | "memory"
      | "order"
      | "build"
      | "reach"
      | "secretless"
    >,
    drains: Drains = new Map(),
    extra = false,
  ) => {
    const jobs = on(c.name);

    if (waiter.host !== null)
      return (
        c.deploys === waiter.host && c.compatibility === version && !jobs.some((p) => p.stopping)
      );

    if (c.refusing !== null || turning?.agent === c.name) return false;

    // Nix's daemon builds it, outside the agent's jobs and their memory, which only an extra one counts in.
    if (waiter.build !== null)
      return (
        c.refusingBuilds === null &&
        runsKind(c, waiter) &&
        c.compatibility === version &&
        (extra ? takesExtra(c, drains) : building(c.name) < c.builds) &&
        !jobs.some((p) => p.stopping)
      );

    return (
      runsKind(c, waiter) &&
      c.compatibility === version &&
      slotsLeft(c, waiter.evaluation) > 0 &&
      // A hold stops background evaluations no memory counts beside it whatever it waits for
      // (`grantHolds`), so none starts there while one is held or waits.
      (!waiter.evaluation ||
        (waiter.background
          ? // One that may hold memory already counts wherever its agent may be; one that waits only
            // once its agent said its host.
            !holds.some(
              (h) =>
                h.state !== "disk" &&
                diskWait(h) === null &&
                (since(h) !== null || seen.has(h.agent)) &&
                evaluatorsApart(h.agent).includes(c.name),
            )
          : holdsBack(c.name, waiter.order).length === 0)) &&
      fits(c, waiter, drains) &&
      !jobs.some((p) => p.stopping)
    );
  };

  /**
   * Whether only an agent the build prefers may take it now: one is connected and takes builds, though it
   * may have no build slot free.
   */
  const awaitsPreferred = (w: Waiter) =>
    w.patient &&
    [...connections.values()].some(
      (c) =>
        w.prefer.includes(c.name) &&
        turning?.agent !== c.name &&
        c.refusing === null &&
        c.refusingBuilds === null &&
        c.compatibility === version &&
        runsKind(c, w),
    );

  /**
   * The agents that take the waiter now. While `holders` has one, only those that hold all of it: a job
   * runs alone on a smaller one only while none is there.
   */
  const candidates = (w: Waiter, drains: Drains, extra = false) => {
    const able = [...connections.values()].filter((c) => takes(c, w, drains, extra));

    if (awaitsPreferred(w)) return able.filter((c) => w.prefer.includes(c.name));

    return holders(w).length > 0 ? able.filter((c) => holdsWhole(c, w.memory)) : able;
  };

  /**
   * Keeps room for a job no agent takes (`drainFor`): for the first in turn, and for those of a default
   * branch's push or a release check, one on each agent. Otherwise small jobs, which keep coming, pass its larger one on
   * its agent for as long as another agent keeps the room.
   */
  const keep = (drains: Map<string, Drain>, w: Waiter) => {
    if (w.background || w.build !== null || (drains.size > 0 && !Slots.goesFirst(w))) return;
    const kept = drainFor(w, drains);

    if (kept !== null) drains.set(kept.agent, kept.drain);
  };

  /** The room the agents keep for waiting jobs, as `assign` sees it (`keep`). */
  const drained = (): Drains => {
    const drains = new Map<string, Drain>();
    const waiting = waiters.filter((w) => !w.background && w.build === null);
    let foremost = waiting.filter(Slots.goesFirst).length;

    for (const w of inTurn(waiting, clock)) {
      // After the first, only those that go first keep any.
      if (drains.size > 0 && foremost === 0) break;

      if (Slots.goesFirst(w)) foremost--;

      if (pick(candidates(w, drains), w) === undefined) keep(drains, w);
    }

    return drains;
  };

  /** Takes a job out of the queue. */
  const leave = (waiter: Waiter) => {
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.left?.();
  };

  /**
   * What a waiting job waits for (Waits): an agent that takes its kind of job, one that refuses them now to
   * take them again, a slot of one, or where a slot is free, its memory, which holds and older jobs keep too.
   * While an agent holds all of the job, the smaller ones don't count (`candidates`).
   */
  const waitsFor = (w: Waiter): Waits.Reason => {
    if (w.host !== null) return "agent";

    const able = [...connections.values()].filter(
      (c) =>
        runsKind(c, w) &&
        c.compatibility === version &&
        // One that refuses jobs offers no slots.
        (w.build === null ? c.slots > 0 || c.refusing !== null : c.builds > 0),
    );

    const open = able.filter(
      (c) => c.refusing === null && (w.build === null || c.refusingBuilds === null),
    );

    if (open.length === 0) return able.length === 0 ? "agent" : "refused";

    const fit = holders(w).length > 0 ? open.filter((c) => holdsWhole(c, w.memory)) : open;

    if (fit.length === 0) return "agent";

    const slots = fit.some((c) => turning?.agent !== c.name && slotsLeft(c, w.evaluation) > 0);

    return w.build === null && slots ? "memory" : "slot";
  };

  /**
   * Tells a job what it waits for when that changed. Looked at only now: an agent may have taken the job, or
   * the reason changed, while others were told.
   */
  const retell = (w: Waiter) =>
    Effect.suspend(() => {
      if (w.told === null || !waiters.includes(w)) return Effect.void;
      const why = reason(w);

      if (why === w.told) return Effect.void;
      w.told = why;

      return w.onWaiting(why);
    });

  const retelling = Semaphore.makeUnsafe(1);

  /**
   * Tells all jobs of an agent that came or left for good, in its own fiber: up to 150 wait, each a database
   * write. One pass at a time, so an older reason never lands after a newer one.
   */
  const retellAll = Effect.suspend(() =>
    Effect.forEach(
      waiters.filter((w) => w.host === null),
      retell,
      { discard: true },
    ),
  ).pipe(retelling.withPermits(1), Effect.forkDetach);

  const assign = Effect.gen(function* () {
    // Holds first, so the jobs see the room they leave.
    yield* grantHolds;
    // Read once, so nothing runs between seeing an agent's room and taking it, and after the holds, which may
    // take long to say what they wait for.
    const now = yield* Clock.currentTimeMillis;
    clock = now;

    const drains = new Map<string, Drain>();

    // In turn, from a copy, since assigning a waiter takes it out of the list; background evaluations
    // only while no other evaluation waits.
    for (const { waiter, extra } of turns(now)) {
      // One that left since the copy, such as a cancelled run's.
      if (!waiters.includes(waiter)) continue;

      if (waiter.background && waiters.some((w) => w.evaluation && !w.background)) continue;

      const agent = pick(candidates(waiter, drains, extra), waiter);

      if (agent === undefined) {
        keep(drains, waiter);
        continue;
      }

      leave(waiter);

      const evaluators =
        waiter.evaluation && (agent.memory !== null || agent.live !== null)
          ? evaluatorsOn(agent, waiter, drains)
          : null;

      const reserves =
        waiter.host === null && waiter.build === null
          ? reserve(agent, waiter.memory) * (evaluators ?? 1)
          : extra
            ? agent.extraBuildMemory!
            : 0;

      const workspace = waiter.workspaces === null ? null : slotOn(agent.name, waiter.workspaces);

      waiter.assigned({
        name: agent.name,
        platform: agent.platform,
        workspace,
        memory: evaluators === null ? null : evaluators * Evaluators.memory,
      });

      const p: Placed = {
        agent: agent.name,
        exited: Deferred.makeUnsafe<number>(),
        at: now,
        deploy: waiter.host !== null,
        build: waiter.build !== null,
        background: waiter.background,
        evaluation: waiter.evaluation,
        reserves,
        ...(evaluators === null ? {} : { grant: evaluators * Evaluators.memory }),
        // An unranked job (Waiter `rank`) counts for no project.
        ...(waiter.project === "" ? {} : { project: waiter.project }),
        ...(workspace === null ? {} : { workspace }),
        ...(waiter.host === null ? {} : { records: agent.records }),
        stopping: false,
      };

      // The agent hears of it from the job's own fiber, once it is journaled (`start`).
      placed.set(waiter.job.id, p);
      // In one step with it, or the job's own look at the queue could take it for stopped (`run`).
      Deferred.doneUnsafe(waiter.placed, Effect.succeed(p));
    }

    // A job that still waits stops the background evaluations of an agent that would take it without them.
    for (const w of waiters.filter((w) => !w.background)) {
      const freed = [...connections.values()].filter((c) => {
        if (!on(c.name).some((p) => p.background && !p.stopping)) return false;
        without = c.name;

        try {
          return candidates(w, new Map()).includes(c);
        } finally {
          without = null;
        }
      });

      const agent = pick(freed, w);

      if (agent !== undefined) preempt([agent.name]);
    }

    // The jobs placed just now change what the waiting holds wait for.
    yield* grantHolds;

    // And the holds what the waiting evaluations wait for. A build that prefers an agent may wait for another now.
    for (const waiter of waiters.filter(
      (w) => w.evaluation || (w.build !== null && w.prefer.length > 0),
    ))
      yield* retell(waiter);
  });

  /**
   * Tells the agent to start the worker the waiter's job was placed with, unless the job ended or was
   * stopped since: its agent left meanwhile, or the job was cancelled, whose stop the agent answered.
   */
  const start = (waiter: Waiter, p: Placed) =>
    Effect.sync(() => {
      const agent = connections.get(p.agent);

      if (placed.get(waiter.job.id) !== p || p.stopping || agent === undefined) return;
      Queue.offerUnsafe(agent.orders, {
        _tag: "Start",
        job: waiter.job.id,
        token: waiter.job.token,
        pool: waiter.pool,
        ...(sandboxed(waiter.pool)
          ? {
              egress: {
                ...(egress ?? { allow: [], allowPrivate: [] }),
                ...(waiter.reach.length === 0 ? {} : { reach: waiter.reach }),
              },
            }
          : {}),
        ...(waiter.host === null ? {} : { deploy: true }),
        ...(waiter.evaluation ? { evaluation: true } : {}),
        ...(waiter.build === null ? {} : { build: waiter.build }),
      });
    });

  /** Not to be interrupted, or its place would be free with nobody handing it out. */
  const finish = (job: string, code: number) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const p = placed.get(job);

        if (p === undefined) return;
        placed.delete(job);
        yield* Deferred.succeed(p.exited, code);
        yield* assign;
      }),
    );

  /**
   * What tells a job why it waits. A write that failed, as on a full disk, only leaves the old reason: it would end
   * the job's wait otherwise, or whatever handed places out just then, and the job would stay queued for good.
   */
  const telling =
    (onWaiting: ((reason: string) => Effect.Effect<void>) | undefined) => (reason: string) =>
      (onWaiting?.(reason) ?? Effect.void).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not say what a job waits for", cause),
        ),
      );

  /**
   * The jobs placed on an agent that is away count as lost once it stayed away for `reconnectGrace`, its
   * deploys once for `deployGrace`, unless it connected since `generation`.
   */
  const away = (agent: string, generation: number) =>
    Effect.gen(function* () {
      const lose = (deploys: boolean) =>
        Effect.gen(function* () {
          const back = () => (generations.get(agent) ?? 0) !== generation;

          if (back()) return;

          // The agent may connect while a `finish` yields.
          for (const [job, p] of Array.from(placed))
            if (!back() && p.agent === agent && p.deploy === deploys) yield* finish(job, -1);

          // A job that waited for it may now run on a smaller agent, and a build that has no agent left
          // builds on the controller.
          if (!deploys && graced.delete(agent)) {
            // Another one's turn. It switches as it comes back, or is asked again.
            if (turning?.agent === agent) turning = null;

            yield* unbuildable;
            yield* assign;
            yield* retellAll;
          }
        });

      yield* Effect.sleep(reconnectGrace).pipe(Effect.andThen(lose(false)), Effect.forkDetach);
      yield* Effect.sleep(deployGrace).pipe(Effect.andThen(lose(true)), Effect.forkDetach);
    });

  /** Agents with workers adopted at the start that hadn't connected then, whose grace runs (`away`). */
  const absent = new Set<string>();

  /** Why each agent `of` would take nothing now: its host admits no jobs, takes no builds, or it is away. */
  const unavailable = (
    of: (a: {
      readonly platform: string;
      readonly evaluator: boolean;
      readonly evaluates: boolean;
      readonly builds: number;
    }) => boolean,
    build = false,
  ) =>
    [...seen].flatMap(([name, a]) =>
      !of(a)
        ? []
        : // Not while it may just be reconnecting, as agents do many times an hour: each change is told to every job.
          !connections.has(name) && !graced.has(name)
          ? sleepers.some((s) => s.name === name)
            ? []
            : [`${name} is away`]
          : a.refusing !== null
            ? [`${name}'s host admits no jobs: ${a.refusing}`]
            : build && a.refusingBuilds !== null
              ? [`${name} takes no builds: ${a.refusingBuilds}`]
              : turning?.agent === name
                ? [`${name} takes no new jobs until it runs the controller's Calder`]
                : [],
    );

  /**
   * What a waiting job waits for: the agents that may take it, or one of a system it may run on, how the
   * wakes of those systems' sleepers went, and their agents that take nothing; an evaluation, an agent with room for it, the holds
   * that keep it from one, and the agents that evaluate but take nothing.
   */
  const reason = (w: Waiter) => {
    if (w.evaluation)
      return [
        "an agent with room to evaluate it",
        ...[...connections.values()].flatMap((c) => {
          const by = evaluates(c) ? holdsBack(c.name, w.order).map((h) => h.label) : [];

          return by.length === 0 ? [] : [`${c.name} waits for ${by.join(", ")} on its host`];
        }),
        ...unavailable(evaluates),
      ].join("; ");

    const systems = systemsOf(w);
    const build = w.build !== null;

    const first = awaitsPreferred(w) ? `, for its first ${preferFor} ${w.prefer.join(" or ")}` : "";

    const able = build
      ? " that builds"
      : // So a job that waits beside free slots says why.
        w.memory === null
        ? ""
        : ` with room for its ${gib(w.memory)}`;

    // Named where some are there: "an agent of aarch64-linux" sent people looking for a missing machine.
    const whole = holders(w);
    const names = whole.length > 0 ? whole : ofKind(w, false);

    return [
      names.length === 0
        ? `an agent of ${systems.join(" or ")}${able} to take it${first}`
        : `a slot of ${names.join(" or ")}${able}`,
      ...sleepers.flatMap((s) => {
        const wake = wakes.get(s.name);

        return !systems.includes(s.platform) || wake === undefined || wake.connected
          ? []
          : [wake.failure ?? `waking ${s.name}`];
      }),
      ...[...connections.values()].flatMap((c) =>
        build && c.extraBuildMemory !== null && runsKind(c, w)
          ? `beyond ${c.builds} builds, ${c.name} needs a slot and ${gib(c.extraBuildMemory)} for one more`
          : [],
      ),
      ...unavailable(
        (a) => systems.includes(a.platform) && !a.evaluator && (!build || a.builds > 0),
        build,
      ),
    ].join("; ");
  };

  /** What a deploy of `host` waits for: its agent, as it is now. */
  const hostReason = (host: string) => {
    const agent = [...connections.values()].find((c) => c.deploys === host);

    if (agent === undefined) return `${host}'s agent to connect`;

    return agent.compatibility !== version
      ? `${host}'s agent, which has compatibility version ${agent.compatibility}, not ${version}`
      : `${host}'s agent to stop a worker the controller doesn't know`;
  };

  /** Tells the jobs that wait for `platform` what happened, and what they wait for now. */
  const tell = (platform: string, text: string, buildsOnly = false) =>
    Effect.forEach(
      waiters.filter(
        (w) =>
          systemsOf(w).includes(platform) &&
          !w.evaluation &&
          w.host === null &&
          (!buildsOnly || w.build !== null),
      ),
      (w) =>
        Effect.suspend(() =>
          // A job an agent took meanwhile no longer waits.
          waiters.includes(w) ? Effect.andThen(w.onLog(text), retell(w)) : Effect.void,
        ),
      { discard: true },
    );

  /**
   * Wakes a sleeper's host in a fiber of its own, which outlives the job that asked: other jobs wait for
   * the agent too, and the wake on record has to settle before another starts.
   */
  const wake = (sleeper: Sleeper, at: number) => {
    const attempt: Wake = { at, failure: null, connected: false };

    const fail = (failure: string) =>
      Effect.gen(function* () {
        if (wakes.get(sleeper.name) !== attempt || attempt.connected) return;
        attempt.failure = failure;
        yield* Effect.logWarning(failure);
        yield* tell(sleeper.platform, failure);
      });

    const failed = (why: string) => fail(`waking ${sleeper.name} failed: ${why.split("\n")[0]}`);

    return Effect.sync(() => wakes.set(sleeper.name, attempt)).pipe(
      Effect.andThen(
        Effect.forkDetach(
          Effect.gen(function* () {
            yield* Effect.logInfo(`waking ${sleeper.name}`);
            yield* tell(sleeper.platform, `waking ${sleeper.name}`);
            yield* sleeper.wake.pipe(
              // The host is up, and its agent connects by itself.
              Effect.andThen(Effect.never),
              Effect.timeoutOrElse({
                duration: wakeTimeout,
                orElse: () =>
                  fail(`${sleeper.name} didn't connect within ${wakeTimeout} of waking it`),
              }),
              Effect.catch((error) => failed(error.message)),
              Effect.catchDefect((defect) => failed(String(defect))),
            );
          }),
        ),
      ),
      Effect.uninterruptible,
    );
  };

  /**
   * Whether the sleeper's agent, as last seen, could take a job of `kind` once its host is up: it runs
   * that kind of job, and while an agent that holds all of it is there (`holders`), it holds all of it
   * too, since the job then goes to no smaller one. A Play build that only dev-hauke-tasks holds whole
   * woke the tower, which then sat idle and couldn't sleep. One not seen since the controller started
   * is woken, since nothing says what it takes.
   */
  const mayTake = (sleeper: Sleeper, kind: Kind) => {
    const known = seen.get(sleeper.name);

    return (
      known === undefined ||
      (runsKind(known, kind) && (holdsWhole(known, kind.memory) || holders(kind).length === 0))
    );
  };

  /**
   * Wakes the hosts of the sleepers that could take a job of `kind` (`mayTake`) and whose agents have
   * been away for `awayBeforeWake`, each once per `wakeEvery` and only after its last wake brought the
   * agent or failed.
   */
  const rouse = (kind: Kind) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      for (const sleeper of sleepers) {
        if (
          ![kind.platform, ...kind.also].includes(sleeper.platform) ||
          connections.has(sleeper.name) ||
          !mayTake(sleeper, kind)
        )
          continue;
        const away = leftAt.get(sleeper.name);

        if (away !== undefined && now - away < Duration.toMillis(awayBeforeWake)) continue;
        const last = wakes.get(sleeper.name);

        const due =
          last === undefined ||
          (now - last.at >= Duration.toMillis(wakeEvery) &&
            (last.connected || last.failure !== null));

        if (due) yield* wake(sleeper, now);
      }
    });

  return {
    // Only while it waits, and once its agent heard of it, may it be interrupted: in between nobody else would give
    // back what it got.
    run: (job, platform, options) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const asking = yield* Clock.currentTimeMillis;
          const since = options?.rank?.since ?? asking;
          const patience = since + Duration.toMillis(preferFor) - asking;

          const waiter: Waiter = {
            job,
            platform,
            pool: options?.pool ?? "trusted",
            also: options?.also ?? [],
            assigned: options?.assigned ?? (() => {}),
            workspaces: options?.workspaces ?? null,
            evaluation: options?.evaluation === true,
            background: options?.evaluation === true && options.background === true,
            host: options?.host ?? null,
            build: options?.build ?? null,
            reach: options?.reach ?? [],
            secretless: options?.secretless === true,
            memory: options?.memory ?? null,
            evaluators: options?.evaluators ?? 1,
            prefer: options?.prefer ?? [],
            patient:
              options?.build !== undefined &&
              options.wait !== false &&
              (options.prefer?.length ?? 0) > 0 &&
              patience > 0,
            placed: Deferred.makeUnsafe<Placed>(),
            abandoned: Deferred.makeUnsafe<void>(),
            onWaiting: telling(options?.onWaiting),
            told: null,
            onLog: options?.onLog ?? (() => Effect.void),
            ahead:
              options?.evaluation === true &&
              options.background !== true &&
              options.rank?.background !== true,
            order: asked,
            seq: asked++,
            since,
            project: options?.rank?.project ?? "",
            expected: options?.rank?.expected ?? 0,
            run: options?.rank?.run ?? 0,
            critical: options?.rank?.critical,
            follows: options?.rank?.follows,
            head: options?.rank?.head,
            main: options?.rank?.main,
            release: options?.rank?.release,
          };

          waiters.push(waiter);
          yield* assign;
          const now = yield* Clock.currentTimeMillis;
          const waits = waiters.includes(waiter);

          // Stopped while places were handed out.
          if (!waits && !Deferred.isDoneUnsafe(waiter.placed)) {
            yield* assign;

            return -2;
          }

          // An evaluation that no agent that evaluates is around for runs on the controller instead of
          // waiting, unless the last one left less than `evaluatorAbsence` ago.
          if (
            waits &&
            (options?.wait === false ||
              (waiter.evaluation && !evaluatorAround(now, waiter.pool)) ||
              (waiter.build !== null && !buildable(waiter)))
          ) {
            leave(waiter);

            return -2;
          }

          if (waits) {
            waiter.left = tracker.begin({ pool: "agents", platform }, () => waitsFor(waiter));
            waiter.told = waiter.host !== null ? hostReason(waiter.host) : reason(waiter);
          }

          // Then others may take it. `assign` gets its own fiber: it may place this very job, whose end must not
          // stop it halfway.
          const impatient = waiter.patient
            ? Effect.sleep(patience).pipe(
                Effect.andThen(Effect.sync(() => (waiter.patient = false))),
                Effect.andThen(Effect.forkDetach(assign)),
                Effect.andThen(Effect.never),
              )
            : Effect.never;

          // While the job waits, no connected agent of its platforms has a free slot. An evaluation wakes no
          // sleeper, which evaluates only while it is up anyway, and a deploy waits for its host to wake by
          // itself: it deploys once the host is up.
          const rousing =
            waiter.evaluation || waiter.host !== null
              ? Effect.never
              : Effect.suspend(() => (awaitsPreferred(waiter) ? Effect.void : rouse(waiter))).pipe(
                  Effect.andThen(Effect.sleep(wakeCheck)),
                  Effect.forever,
                );

          // An evaluation gives up only once the evaluators stalled for `within`: connected ones ran no job, such
          // as ones that offer no slots. Behind a busy one it waits, since its own turn there comes sooner than
          // the controller's evaluation: infra-1036 gave up after 2 minutes behind another run's 5-minute
          // evaluation, and srv-2 then took 10. Only time between two looks that saw the same connection counts:
          // while none stays connected, `evaluatorAbsence` decides, as for a new evaluation.
          const stalled = (within: Duration.Input) =>
            Effect.gen(function* () {
              let idle = 0;
              let at = yield* Clock.currentTimeMillis;
              let before = new Set(evaluators(waiter.pool));

              while (true) {
                yield* Effect.sleep(wakeCheck);
                const now = yield* Clock.currentTimeMillis;

                if (!evaluatorAround(now, waiter.pool)) return;

                const present = evaluators(waiter.pool);

                if (evaluatorBusy(now, waiter.pool)) idle = 0;
                // A connection that is the same as at the last look stayed connected since.
                else if (present.some((c) => before.has(c))) idle += now - at;

                if (idle >= Duration.toMillis(within)) return;
                at = now;
                before = new Set(present);
              }
            });

          const given = Deferred.await(waiter.abandoned).pipe(
            options?.within === undefined ? (e) => e : Effect.raceFirst(stalled(options.within)),
            Effect.raceFirst(options?.withdraw ?? Effect.never),
            Effect.as(undefined),
          );

          const p = yield* restore(
            waits
              ? waiter
                  .onWaiting(waiter.told!)
                  .pipe(
                    Effect.andThen(
                      Effect.raceFirst(
                        Effect.raceFirst(
                          Deferred.await(waiter.placed),
                          Effect.raceFirst(rousing, impatient),
                        ),
                        given,
                      ),
                    ),
                  )
              : Deferred.await(waiter.placed),
          ).pipe(
            // The jobs it held back (`drainFor`) go on, and so do those behind it when it got a place already.
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                if (placed.has(job.id)) return finish(job.id, -1);

                if (waiters.includes(waiter)) leave(waiter);

                return assign;
              }),
            ),
          );

          // It gave up without an agent or was stopped, unless one took it in the same instant: then it runs after all.
          if (p === undefined && !placed.has(job.id)) {
            if (waiters.includes(waiter)) leave(waiter);
            yield* assign;

            return -2;
          }

          const taken = p ?? placed.get(job.id)!;

          // Journaled before the agent hears of it, and both or neither. A stop that comes meanwhile keeps it
          // from starting: the agent answers that it doesn't run it. One the journal didn't take never
          // starts, and gives its slot back as lost.
          const journaled = yield* (
            options?.placing?.({
              agent: taken.agent,
              at: taken.at,
              deploy: taken.deploy,
              build: taken.build,
              background: taken.background,
              evaluation: taken.evaluation,
              reserves: taken.reserves,
              ...(taken.grant === undefined ? {} : { grant: taken.grant }),
              ...(taken.project === undefined ? {} : { project: taken.project }),
              ...(taken.records === undefined ? {} : { records: taken.records }),
            }) ?? Effect.void
          ).pipe(
            Effect.andThen(start(waiter, taken)),
            Effect.as(true),
            Effect.catchCause(() => Effect.as(finish(waiter.job.id, -1), false)),
          );

          if (!journaled) return -1;

          return yield* restore(
            (options?.onPlaced?.(taken.agent) ?? Effect.void).pipe(
              Effect.andThen(Deferred.await(taken.exited)),
            ),
          );
        }),
      ),
    adopt: (job, placement) =>
      Effect.gen(function* () {
        const p: Placed = { ...placement, exited: Deferred.makeUnsafe<number>(), stopping: false };
        placed.set(job, p);

        // As if it left as the controller started.
        if (!connections.has(placement.agent) && !absent.has(placement.agent)) {
          absent.add(placement.agent);
          yield* away(placement.agent, generations.get(placement.agent) ?? 0);
        }

        return Deferred.await(p.exited);
      }),
    hold: (agent, bytes, options) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        const h = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const h: Hold = {
              build: options?.build,
              agent,
              bytes,
              label: options?.label ?? agent,
              granted: Deferred.makeUnsafe<void>(),
              state: "waiting",
              order: asked++,
              onWaiting: telling(options?.onWaiting),
              told: null,
            };

            holds.push(h);

            if (options?.running === true) grant(h, now);

            return h;
          }),
          (h) =>
            Effect.suspend(() => {
              const at = holds.indexOf(h);

              if (at >= 0) holds.splice(at, 1);

              return assign;
            }),
        );

        yield* assign;

        // Some of what it waits for ends without anything that assigns again, such as an evaluation that
        // turns hung at `evaluationCap` or one that stops waiting. So while it waits, it assigns again
        // every `wakeCheck`, in a fiber that ends by itself: interrupting one could cut an assignment short.
        yield* Effect.forkDetach(
          Effect.gen(function* () {
            while (since(h) === null && holds.includes(h)) {
              yield* Effect.sleep(wakeCheck);
              yield* assign;
            }
          }),
        );

        if (since(h) !== null) return;

        const platform = seen.get(agent)?.platform;

        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            tracker.begin(
              { pool: "reserves", ...(platform === undefined ? {} : { platform }) },
              () =>
                h.build !== undefined && diskWait(h) !== null
                  ? "refused"
                  : connections.has(agent)
                    ? "memory"
                    : "agent",
            ),
          ),
          () => Deferred.await(h.granted),
          (end) => Effect.sync(end),
        );
      }),
    stop: (job) =>
      Effect.suspend(() => {
        const p = placed.get(job);
        const waiter = waiters.find((w) => w.job.id === job);

        if (p !== undefined) stopJob(job, p);

        if (waiter === undefined) return Effect.void;
        // At once: a cancelled run's jobs end one by one, and one that still waited would get what another left. Its
        // `run` passes on what it held back, after the stops that come with this one.
        leave(waiter);

        return Effect.yieldNow.pipe(
          Effect.andThen(Deferred.succeed(waiter.abandoned, undefined)),
          Effect.forkDetach,
        );
      }),
    connect: (auth, agent, socket) => {
      const at = ++arrivals;

      return Stream.unwrap(
        Effect.gen(function* () {
          yield* check(auth);

          return Stream.callback<AgentOrder, Unauthorized>((orders) =>
            Effect.gen(function* () {
              const previous = connections.get(auth.name);

              // The stream ends by its queue: this effect's own failure ends nothing.
              if (previous !== undefined && previous.socket > socket) {
                yield* Queue.fail(
                  orders,
                  Unauthorized.make({ reason: `agent ${auth.name} works on a newer connection` }),
                );

                return;
              }

              if (previous !== undefined) Queue.endUnsafe(previous.orders);
              const generation = (generations.get(auth.name) ?? 0) + 1;
              generations.set(auth.name, generation);
              const evaluator = agent.evaluator === true;
              const evaluating = !evaluator && agent.evaluates === true;
              const portableOnly = agent.portableOnly === true;
              const reachesHosts = agent.reachesHosts === true;
              const pools = agent.pools ?? ["trusted"];
              // The controller's config, not the agent, says who deploys a host: an agent's token proves
              // only its name.
              const announced = agent.deploys ?? null;

              const deploys =
                announced !== null && deployers[announced] === auth.name ? announced : null;

              if (announced !== null && deploys === null)
                yield* Effect.logWarning(
                  `agent ${auth.name} says it deploys ${announced}, which the controller's config gives ${deployers[announced] ?? "no agent"}: it gets none of its deploys`,
                );

              const headroom = HostMemory.headroomOf(agent.headroom);

              // An agent that admits by its host's memory places jobs by its reach; `memory` is what an
              // older controller would fill.
              const memory =
                headroom === null
                  ? bytes(agent.memory)
                  : (bytes(agent.reach) ?? bytes(agent.memory));

              const each = bytes(agent.each);
              const extraBuildMemory = bytes(agent.extraBuildMemory);
              const host = agent.host ?? null;
              const builds = Math.max(0, agent.builds ?? 0);
              const evaluations = evaluating ? Math.max(0, agent.evaluations ?? 0) : 0;
              const refusing = agent.refusing ?? null;
              const refusingBuilds = agent.refusingBuilds ?? null;

              const allowsReservedBuilds =
                refusing === null && refusingBuilds !== null && agent.allowsReservedBuilds === true;

              const beforeBuilds = seen.get(auth.name)?.refusingBuilds ?? null;

              const live =
                headroom === null
                  ? null
                  : { sample: liveOf(agent.room), at: yield* Clock.currentTimeMillis };

              const connection: Connection = {
                name: auth.name,
                platform: agent.platform,
                slots: agent.slots,
                compatibility: agent.compatibility,
                evaluator,
                evaluates: evaluating,
                portableOnly,
                reachesHosts,
                pools,
                deploys,
                memory,
                each,
                host,
                live,
                builds,
                extraBuildMemory,
                evaluations,
                refusing,
                refusingBuilds,
                allowsReservedBuilds,
                orders,
                socket,
                records: agent.records === true,
              };

              connections.set(auth.name, connection);
              // At once: an agent that drops while the rest waits for a write would count as connected for good.
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  // Read first: between taking the connection away and recording when, nothing may run, or
                  // `rouse` would see the agent neither connected nor just gone, and wake its host.
                  const now = yield* Clock.currentTimeMillis;

                  if (connections.get(auth.name) !== connection) return;
                  connections.delete(auth.name);
                  leftAt.set(auth.name, now);
                  graced.add(auth.name);
                  yield* Effect.logInfo(`agent ${auth.name} disconnected`);

                  if (evaluates(connection) && connection.compatibility === version)
                    yield* evaluatorGone(now, connection);
                  yield* away(auth.name, generation);

                  // A build that waited for this agent goes to another.
                  if (waiters.some((w) => w.patient && w.prefer.includes(auth.name)))
                    yield* Effect.forkDetach(assign);
                }),
              );
              const onNewestSocket = socket >= (newestSocket.get(auth.name) ?? socket);

              if (onNewestSocket) newestSocket.set(auth.name, socket);
              const compatible = agent.compatibility === version;
              graced.delete(auth.name);

              if (compatible) departed.delete(auth.name);
              // One that replaced an agent that evaluates, such as one of another Calder, left like a
              // dropped one, whose finalizer then finds itself replaced.
              else if (
                previous !== undefined &&
                evaluates(previous) &&
                previous.compatibility === version
              )
                yield* evaluatorGone(yield* Clock.currentTimeMillis, previous);
              seen.set(auth.name, {
                platform: agent.platform,
                slots: agent.slots,
                build: agent.build,
                compatibility: agent.compatibility,
                evaluator,
                evaluates: evaluating,
                portableOnly,
                reachesHosts,
                pools,
                deploys,
                memory,
                each,
                host,
                live: live !== null,
                builds,
                evaluations,
                refusing,
                refusingBuilds,
                allowsReservedBuilds,
              });

              // It switched, so the jobs that waited for it go to it at once.
              if (turning?.agent === auth.name && agent.build !== turning.build) turning = null;

              const unknown = agent.running.filter((job) => !placed.has(job));

              for (const job of unknown)
                placed.set(job, {
                  agent: auth.name,
                  exited: Deferred.makeUnsafe<number>(),
                  at: 0,
                  deploy: false,
                  build: false,
                  background: false,
                  evaluation: false,
                  // Its size is unknown, and no job goes to the agent until it stopped.
                  reserves: 0,
                  stopping: true,
                });

              // A copy, since finishing a job takes it out of the map.
              for (const [job, p] of Array.from(placed)) {
                if (p.agent !== auth.name) continue;

                // Workers that exited while the agent was away can't report it any more.
                if (!agent.running.includes(job)) yield* finish(job, -1);
                else if (p.stopping) Queue.offerUnsafe(orders, { _tag: "Stop", job });
              }

              yield* Effect.logInfo(
                `agent ${auth.name} (${agent.platform}, ${agent.slots} slots${memory === null ? "" : ` in ${gib(memory)}`}${evaluator ? ", evaluations only" : portableOnly ? ", other systems' tasks only" : ""}${
                  evaluating
                    ? `, evaluates${evaluations === 0 ? "" : ` ${evaluations} at once`}`
                    : ""
                }${builds === 0 ? "" : `, ${builds} builds`}${pools.some(sandboxed) ? ", pull requests sandboxed" : ""}${
                  deploys === null ? "" : `, deploys ${deploys}`
                }) connected${connection.refusing === null ? "" : `; its host admits no jobs: ${connection.refusing}`}${
                  connection.refusingBuilds === null
                    ? ""
                    : `; takes no${connection.allowsReservedBuilds ? " ordinary" : ""} builds: ${connection.refusingBuilds}`
                }`,
              );
              const woken = wakes.get(auth.name);

              if (woken !== undefined && !woken.connected) {
                woken.connected = true;
                const connected = `${auth.name} connected after ${Math.round(((yield* Clock.currentTimeMillis) - woken.at) / 1000)} s`;
                yield* Effect.logInfo(connected);
                yield* tell(agent.platform, connected);
              }

              if (unknown.length > 0) {
                yield* Effect.logWarning(
                  `agent ${auth.name} runs ${unknown.length} workers of jobs this controller doesn't know: it stops them before it gets new jobs`,
                );
              }

              if (agent.compatibility !== version) {
                const behind = agent.compatibility < version ? "it is" : "the controller is";
                yield* Effect.logWarning(
                  `agent ${auth.name} (Calder build ${agent.build}) has compatibility version ${agent.compatibility}, not ${version}: it gets no jobs until ${behind} deployed`,
                );
              }

              // It may have come back without the builds it took before, or of another version.
              yield* unbuildable;

              if (beforeBuilds !== null && refusingBuilds === null)
                yield* tell(agent.platform, `${auth.name} takes builds again`, true);
              yield* assign;

              if (beforeBuilds === null && refusingBuilds !== null)
                yield* tell(
                  agent.platform,
                  `${auth.name} takes no builds: ${refusingBuilds}`,
                  true,
                );
              yield* retellAll;

              // After the finalizer, so an agent that drops while this writes still leaves.
              if (onNewestSocket)
                yield* recordUnlessSuperseded(auth.name, connection, at, agent.system ?? null);
            }),
          );
        }),
      );
    },
    // Only from the agent that has the job: another one's token proves another name.
    exited: (auth, job, code) =>
      check(auth).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            placed.get(job)?.agent === auth.name ? finish(job, code) : Effect.void,
          ),
        ),
      ),
    system: (auth, system, socket) => {
      const at = ++arrivals;
      const registration = connections.get(auth.name);

      return check(auth).pipe(
        Effect.andThen(
          registration?.socket === socket
            ? recordUnlessSuperseded(auth.name, registration, at, system)
            : Effect.void,
        ),
      );
    },
    offer: (
      auth,
      slots,
      room,
      refusing = null,
      refusingBuilds = null,
      allowsReservedBuilds = false,
    ) =>
      check(auth).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const connection = connections.get(auth.name);
            const known = seen.get(auth.name);

            if (connection === undefined || known === undefined) return;

            const allowsReserved =
              refusing === null && refusingBuilds !== null && allowsReservedBuilds;

            const changed = connection.slots !== slots;
            const turned = connection.refusing !== refusing;
            const buildsTurned = (connection.refusingBuilds === null) !== (refusingBuilds === null);
            const reservedChanged = connection.allowsReservedBuilds !== allowsReserved;

            // Apply the agent's admission state together before yielding so concurrent checks see no torn pair.
            connection.refusing = refusing;
            known.refusing = refusing;
            connection.refusingBuilds = refusingBuilds;
            known.refusingBuilds = refusingBuilds;
            connection.allowsReservedBuilds = allowsReserved;
            known.allowsReservedBuilds = allowsReserved;

            if (connection.live !== null) connection.live = { sample: liveOf(room), at: now };

            connection.slots = slots;
            known.slots = slots;

            if (turned) {
              yield* refusing === null
                ? Effect.logInfo(`agent ${auth.name}'s host admits jobs again`)
                : Effect.logWarning(`agent ${auth.name}'s host admits no jobs: ${refusing}`);
              // The jobs that wait for its platform say so, or that it takes them again.
              yield* tell(
                connection.platform,
                refusing === null
                  ? `${auth.name}'s host admits jobs again`
                  : `${auth.name}'s host admits no jobs: ${refusing}`,
              );
            }

            if (buildsTurned) {
              yield* refusingBuilds === null
                ? Effect.logInfo(`agent ${auth.name} takes builds again`)
                : Effect.logWarning(
                    `agent ${auth.name} takes no${allowsReserved ? " ordinary" : ""} builds: ${refusingBuilds}`,
                  );
              yield* tell(
                connection.platform,
                refusingBuilds === null
                  ? `${auth.name} takes builds again`
                  : `${auth.name} takes no builds: ${refusingBuilds}`,
                true,
              );
            } else if (reservedChanged && refusingBuilds !== null) {
              yield* allowsReserved
                ? Effect.logInfo(`agent ${auth.name} takes reserved builds again`)
                : Effect.logWarning(
                    `agent ${auth.name} takes no reserved builds: ${refusingBuilds}`,
                  );
            }

            if (changed) yield* Effect.logInfo(`agent ${auth.name} offers ${slots} slots`);

            // What is free changes all the time, so a job that waits for room looks again at every report.
            if (changed || turned || buildsTurned || reservedChanged || connection.live !== null)
              yield* assign;

            // An agent without slots isn't named to those that wait (`ofKind`).
            if (changed) yield* retellAll;
          }),
        ),
      ),
    load,
    usage: () => {
      const drains = drained();

      return [...seen].map(([name, a]) => {
        const { allowsReservedBuilds: _, evaluations: __, ...summary } = a;
        const jobs = on(name);

        const taking =
          connections.has(name) &&
          a.compatibility === version &&
          a.refusing === null &&
          turning?.agent !== name &&
          !jobs.some((p) => p.stopping);

        return {
          name,
          ...summary,
          leftAt: connections.has(name) ? null : (leftAt.get(name) ?? null),
          // As its `slots` count them: evaluations beside them don't.
          running: a.evaluations === 0 ? jobs.length : jobs.filter((p) => !p.evaluation).length,
          connected: connections.has(name),
          graced: graced.has(name),
          current: a.compatibility === version,
          switching: turning?.agent === name,
          free: taking ? Math.max(0, slotsLeft({ ...a, name }, false)) : 0,
          freeBuilds:
            taking && a.refusingBuilds === null ? Math.max(0, a.builds - building(name)) : 0,
          // As `fits` sees it: what the waiting holds and jobs keep is no job's room.
          room:
            a.memory === null && !a.live
              ? null
              : taking
                ? Math.max(0, roomOn(connections.get(name)!, drains))
                : 0,
          first: taking && firstOn(connections.get(name)!, drains),
          stale: taking && a.live && sampleOf(connections.get(name)!) === null,
        };
      });
    },
    reservations: Effect.map(Clock.currentTimeMillis, (now) => {
      const drains = drained();

      return [...connections.values()]
        .filter((c) => c.memory !== null || c.live !== null)
        .map((c) => ({
          agent: c.name,
          live: c.live !== null,
          free: c.live === null ? c.memory : (sampleOf(c, now)?.free ?? null),
          room:
            firstOn(c, drains) || (c.live !== null && sampleOf(c, now) === null)
              ? null
              : roomOn(c, drains),
          jobs: [...placed]
            .filter(([, p]) => p.agent === c.name && p.reserves > 0)
            .map(([job, p]) => ({ job, bytes: p.reserves })),
          holds: holds
            .filter((h) => h.agent === c.name && holdSize(h) > 0)
            .map((h) => ({ label: h.label, bytes: holdSize(h), granted: since(h) !== null })),
          drain: drains.get(c.name) ?? null,
          slots: { taken: inSlots(c).length, of: c.slots },
          evaluations:
            c.evaluations === 0
              ? null
              : { taken: slotted(c.name).length - inSlots(c).length, of: c.evaluations },
          stalls: (sampleOf(c, now)?.pressure ?? 0) >= HostMemory.pressureLimit,
        }));
    }),
    evaluating: (pool) => Effect.map(Clock.currentTimeMillis, (now) => evaluatorAround(now, pool)),
    started: Effect.flatMap(Clock.currentTimeMillis, (now) => evaluatorGone(now)),
    agentOf: (job) => placed.get(job)?.agent,
    awaySince: (host) =>
      Effect.map(Clock.currentTimeMillis, (now): Away | null => {
        if (startedAt !== null && now - startedAt < Duration.toMillis(reconnectGrace)) return null;

        if (
          [...seen].some(
            ([name, a]) => a.deploys === host && (connections.has(name) || graced.has(name)),
          )
        )
          return null;
        const left = deployers[host] === undefined ? undefined : leftAt.get(deployers[host]);

        return left !== undefined
          ? { since: left, left: true }
          : { since: startedAt ?? now, left: false };
      }),
    turnOver: (build) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        if (turning !== null) {
          turning.idle = on(turning.agent).length > 0 ? null : (turning.idle ?? now);

          const late =
            now - turning.at > Duration.toMillis(turnWithin) ||
            (turning.idle !== null && now - turning.idle > Duration.toMillis(switchWithin));

          if (!late) return;
          yield* Effect.logWarning(
            `agent ${turning.agent} didn't switch from Calder build ${turning.build} to ${build} in time, so it takes jobs again`,
          );
          stayed.set(turning.agent, now);
          turning = null;
          yield* assign;
          yield* retellAll;

          return;
        }

        const behind = [...connections.values()]
          .map((c) => ({ c, build: seen.get(c.name)!.build, jobs: on(c.name).length }))
          .filter(
            (a) =>
              a.build !== build &&
              now - (stayed.get(a.c.name) ?? Number.NEGATIVE_INFINITY) >
                Duration.toMillis(turnAgain) &&
              a.c.compatibility === version &&
              a.c.slots + a.c.builds > 0,
          )
          .toSorted((a, b) => b.jobs - a.jobs || b.c.slots - a.c.slots);

        if (behind[0] === undefined) return;
        const { c, build: from, jobs } = behind[0];
        turning = { agent: c.name, build: from, at: now, idle: jobs === 0 ? now : null };
        yield* Effect.logInfo(
          `agent ${c.name} takes no new jobs until it switched from Calder build ${from} to ${build}`,
        );
        // A background evaluation on it asks again elsewhere, and what waited for it alone may go elsewhere now.
        preempt([c.name]);
        yield* assign;
        yield* retellAll;
      }),
    waitingBuilds: (platform, pool) =>
      waiters.filter((w) => w.build !== null && w.platform === platform && w.pool === pool).length,
    rouse,
  };
};

export const layer = Layer.effect(Agents)(
  Effect.gen(function* () {
    const config = yield* Config;
    const spawner = yield* Exec.SpawnerTag;
    const sql = yield* SqlClient.SqlClient;

    if (config.agents === null) return make(null);

    const sleepers = config.agents.wake.map(({ command, ...sleeper }) => ({
      ...sleeper,
      wake: Exec.run(command).pipe(Effect.provideService(Exec.SpawnerTag, spawner)),
    }));

    // An empty file would be a key anyone has.
    const key =
      config.agents.keyFile === null || config.agents.keyFile === undefined
        ? null
        : readFileSync(config.agents.keyFile, "utf8").trim() || null;

    const waits = yield* Waits.Waits;

    const agents = make(
      key,
      compatibility,
      sleepers,
      config.egress,
      Object.fromEntries(Object.entries(config.agents.deploys).map(([host, d]) => [host, d.agent])),
      (state) =>
        Hosts.report(state).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catchCause((cause) =>
            Effect.logWarning(`couldn't record what ${state.host} runs`, cause),
          ),
        ),
      waits,
    );

    yield* agents.started;

    // A checkout has no build of its own, and idle agents switch by themselves within the first minute.
    if (Build.id !== "dev")
      yield* agents.turnOver(Build.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("having an agent switch to this Calder failed", cause),
        ),
        Effect.repeat(Schedule.spaced(turnEvery)),
        Effect.delay("1 minute"),
        Effect.forkScoped,
      );

    return agents;
  }),
);
