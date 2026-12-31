import type * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HostMemory from "#/HostMemory.ts";
import type { Pool } from "#/Protocol.ts";
import type * as Waits from "./Waits.ts";

/** What a step asks the pool for. */
export interface Claim {
  readonly project: string;
  /** Expected run time in ms: shorter goes first, and waiting earns the same amount back. */
  readonly expected: number;
  /** When the step's run was created: between claims that score the same, the older run goes first. */
  readonly run: number;
  /** Work nobody waits for, such as checks of agents' snapshots: it gets a slot only while no other step wants one and another stays free. */
  readonly background?: boolean;
  /**
   * Completes once other work waits for this background claim's job, such as a pull request's install of
   * the same dependencies: from then on the claim queues like that work. Otherwise a background check's
   * install, which never gets the one task slot srv-2 had, held every install of the project for 3 hours (F47).
   */
  readonly raised?: Deferred.Deferred<void>;
  /**
   * On a deploy's or a preview's critical path: it goes before every claim that isn't, and may take one
   * of the lane's slots beyond capacity, so a preview never queues behind a long check.
   */
  readonly critical?: boolean;
  /**
   * Waits for a deploy of a default-branch run, such as the upload of a release its promotion deployed: it
   * scores as if it had waited `followsHeadStart` longer. t3code's mobile-update waited 2.5 hours behind
   * newer pull requests' tests on 3 Dec, and TestFlight waited for it.
   */
  readonly follows?: boolean;
  /**
   * Whether it is of the run its project's merge queue waits for now (Rows `mergeHead`), such as a train's:
   * every other merge of the project waits for it, so it scores as if it had waited `followsHeadStart` longer
   * too, and agents take it with critical and overdue work (`fairly`). Asked each time a queue picks.
   */
  readonly head?: () => boolean;
  /** Of a push to a default branch: agents take it before all others (`foremost`). */
  readonly main?: boolean;
  /**
   * Whether it is of a release check, or one waits for its job now: it goes level with a push's critical
   * claims on agents (`foremost`), and right after critical ones elsewhere (`first`). Asked each time a queue picks.
   */
  readonly release?: () => boolean;
  /** When its job first asked for a slot, for one that asks again, such as a retry: its wait counts from then. */
  readonly since?: number;
  /** Who asks, such as `studienbuch-21 lint`, for the reason others wait. */
  readonly label?: string;
  /** The run it waits for, whose claims `withdraw` takes out of the queue when the run is superseded. */
  readonly owner?: string;
  /**
   * While it waits, an agent of one of the platforms `to` that runs `pool`'s jobs may take it instead
   * (`spill`), which completes `signal`. The claim then no longer waits; its caller runs the job on the
   * agent. The first is the job's own platform, the rest are other systems it may run on.
   */
  readonly spill?: {
    readonly to: ReadonlyArray<string>;
    readonly pool: Pool;
    readonly signal: Deferred.Deferred<void>;
    /** Bytes the job is expected to hold at most, which the agent needs room for (Agents `reservation`). */
    readonly memory?: number | null;
    /**
     * Whether an agent on another host may take it now, connected or not yet past its grace: while it says
     * so, the claim gets no slot here and waits for an agent (Runs `place`).
     */
    readonly elsewhere?: () => boolean;
    /** Whether it should wait in the agents' own queue now instead of here (`join`). */
    readonly joins?: () => boolean;
  };
  /** Bytes the job is expected to hold at most, which a pool with `memory` needs room for here. */
  readonly memory?: number | null;
  /**
   * A deploy, which a pool with `memory` starts whatever the host's memory, like the first of its jobs:
   * a deploy that waits for CI's memory holds back the change everything else waits for.
   */
  readonly deploy?: boolean;
}

/** A disk wait releases the controller's memory too, until the build can fit again. */
export interface BuildReservation {
  readonly release: Effect.Effect<void>;
  readonly tryReserve: () => boolean;
}

interface Waiter extends Claim {
  /** The claim as its caller holds it, so `waitsFor` can tell it from the others. */
  readonly claim: Claim;
  readonly seq: number;
  /** When it queued, or for a raised background claim, when it was raised. */
  since: number;
  readonly granted: Deferred.Deferred<void>;
  /** Ends its wait (`waits`), once it leaves the queue. */
  left?: () => void;
}

/** A claim that holds a slot. */
interface Holder {
  readonly project: string;
  readonly label: string;
  readonly critical: boolean;
  /** Bytes of the host's memory it holds a place for, in a pool with `memory`. */
  readonly reserves: number;
  /** While its job waits for something other than this pool, such as an agent's memory, it holds no slot (`aside`). */
  aside: boolean;
}

/** A pool's side of a host gate: the waiting claim it would grant next, and granting it. */
interface Gated {
  readonly next: () => Waiter | undefined;
  readonly admit: (waiter: Waiter) => void;
  /** Its waiting claims that have a slot of the pool and wait only for the host's memory. */
  readonly waiting: () => ReadonlyArray<Waiter>;
}

/** Critical claims go first, then a release check's. */
const level = (w: Pick<Queued, "critical" | "release">) =>
  w.critical === true ? 0 : w.release?.() === true ? 1 : 2;

/**
 * Whether waiting claim `a` goes before `b` among a host's pools: by `level`, with background work
 * nothing waits for last, then the one that waited longest, then the one that queued first (`seq`, which
 * the host's pools count together).
 */
const rank = (w: Waiter) =>
  level(w) === 2 &&
  w.background === true &&
  (w.raised === undefined || !Deferred.isDoneUnsafe(w.raised))
    ? 3
    : level(w);

const ahead = (a: Waiter, b: Waiter) =>
  rank(a) !== rank(b) ? rank(a) < rank(b) : a.since !== b.since ? a.since < b.since : a.seq < b.seq;

/**
 * This host's memory, which every pool whose jobs run here shares (`make`'s `memory`): a claim starts
 * beside the jobs it admitted only while what the host has free has room for its expected peak and every
 * running job's whole reservation, and the host doesn't stall on memory (HostMemory `admits`). The first
 * job of all its pools starts whatever the host holds, so CI always moves, and so does a deploy
 * (`Claim.deploy`). Without the host's memory, only those start. Its pools grant together (`poke`): each
 * offers the claim it would grant next, and the one that goes first among them (`ahead`) starts, so the
 * order pools happen to be made in doesn't decide which job gets the room. `poke` also looks again once
 * memory came free.
 */
export const hostGate = (options: {
  /** The host's memory now, or null where it can't be read. */
  readonly live: () => HostMemory.Live | null;
  /** Bytes a claim reserves that has no expected peak. */
  readonly each: number;
}) => {
  const pools = new Set<Gated>();
  // A recovered build already had a turn. Give it the next opening before queued work can
  // consume the memory again, even if it needs the host to drain completely.
  const recovering = new Set<() => boolean>();

  return {
    ...options,
    /** The running claims of its pools, and the bytes they reserved together. */
    admitted: 0,
    reserved: 0,
    /** Counts the claims its pools queue, in the order they queue. */
    queued: 0,
    pools,
    recovering,
    poke: () => {
      for (const reserve of recovering) {
        if (!reserve()) break;
        recovering.delete(reserve);
      }

      while (true) {
        let best: { readonly pool: Gated; readonly waiter: Waiter } | undefined;

        for (const pool of pools) {
          const waiter = pool.next();

          if (waiter !== undefined && (best === undefined || ahead(waiter, best.waiter)))
            best = { pool, waiter };
        }

        if (best === undefined) return;
        best.pool.admit(best.waiter);
      }
    },
  };
};

export type HostGate = ReturnType<typeof hostGate>;

/**
 * How much longer a claim that follows a deploy, or whose run a merge queue waits for, counts as having waited, a credit toward its queue age: it
 * goes before another claim that waited less than an hour longer than it, give or take what the two are
 * expected to take. A release's tail doesn't queue behind newer pull requests' steps, nor do they wait for
 * it without end.
 */
export const followsHeadStart = 60 * 60_000;

/** What a queue orders its claims by (`first`). */
export interface Queued {
  readonly project: string;
  readonly expected: number;
  readonly run: number;
  readonly critical?: boolean | undefined;
  readonly follows?: boolean | undefined;
  readonly head?: (() => boolean) | undefined;
  readonly main?: boolean | undefined;
  readonly release?: (() => boolean) | undefined;
  /** When it queued. */
  readonly since: number;
  /** Counts the claims as they queue: the last tie-break. */
  readonly seq: number;
}

/** What a job tells a queue it doesn't wait in from the start, such as the agents', to be ordered there like a claim. */
export type Rank = Pick<
  Queued,
  "project" | "expected" | "run" | "critical" | "follows" | "head" | "main" | "release"
> &
  Pick<Claim, "background" | "since">;

/** What the claim is expected to take less what it has waited, and the head start of one that `follows` or is a merge's. */
const score = (w: Queued, at: number) =>
  w.expected - (at - w.since) - (w.follows === true || w.head?.() === true ? followsHeadStart : 0);

/** Lower goes first: the score, then the older run. */
const before = (a: Queued, b: Queued, at: number) =>
  score(a, at) - score(b, at) || a.run - b.run || a.seq - b.seq;

/**
 * The waiting claim that goes first: the one expected to finish soonest, minus the time it has waited,
 * within a project as across projects, so short work reports quickly and long work still starts once it
 * has waited as long as it is expected to take. Within a project that used to be run order, older runs
 * first, which kept infra's one-file pull requests behind whole-fleet rebuilds of older runs; between
 * claims that score the same, the older run still goes first. A project that `fits` its share goes before
 * one over it, and claims go by `level` before that. The controller's pools and the agents' queue
 * (Agents `assign`, Runs' spill to agents) both take their next claim here.
 */
export const first = <W extends Queued>(
  waiting: ReadonlyArray<W>,
  at: number,
  fits: (project: string) => boolean = () => true,
): W | undefined => {
  // Each project's front is its claim that goes first by `level`, then by `before`.
  const fronts = new Map<string, W>();

  for (const waiter of waiting) {
    const front = fronts.get(waiter.project);

    const goes =
      front === undefined || (level(waiter) - level(front) || before(waiter, front, at)) < 0;

    if (goes) fronts.set(waiter.project, waiter);
  }

  // A project over its share goes only when no other project's front fits; `level` decides among those that do.
  const fitting = [...fronts.values()].filter((w) => fits(w.project));
  const pool = fitting.length > 0 ? fitting : [...fronts.values()];

  return pool.reduce<W | undefined>(
    (best, w) =>
      best === undefined || (level(w) - level(best) || before(w, best, at)) < 0 ? w : best,
    undefined,
  );
};

/**
 * How long past what it is expected to take a claim waits before it goes whatever its project's share
 * (`fairly`), so a project that keeps more jobs running than another can't hold its next job back for good.
 */
export const overdue = 60 * 60_000;

/**
 * How much longer than a default branch's push another claim has waited to go before it. On 24 Dec, a busy
 * day, pushes made 14 % of all step hours, and no other step waited longer than 150 minutes.
 */
export const behindMain = 3 * 60 * 60_000;

/** Whether agents take the claim before all others (`foremost`). */
export const goesFirst = (w: Pick<Queued, "main" | "release">) =>
  w.main === true || w.release?.() === true;

/**
 * The waiting claims an agent looks at first: those of a push to a default branch or of a release check, the
 * push's critical ones and all of the release's before the rest, or all while none waits. What main last
 * merged ships only once its run is through, and behind older pull requests' steps it waited as long as they
 * did. One that queued `behindMain` after another claim waits for that one, so a busy default branch can't
 * hold a pull request back for good.
 */
export const foremost = <W extends Queued>(waiting: ReadonlyArray<W>): ReadonlyArray<W> => {
  const main = waiting.filter(goesFirst);

  if (main.length === 0) return waiting;
  const urgent = main.filter((w) => level(w) < 2);
  const next = urgent.length > 0 ? urgent : main;
  const others = waiting.filter((w) => !goesFirst(w));
  const until = Math.min(...others.map((w) => w.since)) + behindMain;
  const first = next.filter((w) => w.since <= until);

  if (first.length > 0) return first;
  const from = Math.min(...next.map((w) => w.since)) - behindMain;

  return others.filter((w) => w.since < from);
};

/**
 * The waiting claim that goes first where no project has a fixed share, as for agents' slots: of the
 * `foremost`, critical work, a release check's, merges' heads and claims that waited `overdue` first, then the claims whose
 * project runs the fewest jobs where they may go (`load`), then by `first`. A project with few jobs running goes before one that holds most
 * of the slots.
 */
export const fairly = <W extends Queued>(
  waiting: ReadonlyArray<W>,
  at: number,
  load: (claim: W) => number,
): W | undefined => {
  const late = (w: W) => w.head?.() === true || at - w.since - w.expected > overdue;
  const claims = foremost(waiting);
  const urgent = claims.filter((w) => level(w) < 2 || late(w));
  const from = urgent.length > 0 ? urgent : claims;
  const loads = new Map(from.map((w) => [w, load(w)]));
  const fewest = Math.min(...loads.values());
  const fit = from.filter((w) => loads.get(w) === fewest || late(w));

  if (urgent.length === 0) return first(fit, at);

  // They go by score alike, so a stream of critical work can't hold an overdue claim back.
  return first(
    fit.map((w) => ({ ...w, critical: false, release: undefined, claim: w })),
    at,
  )?.claim;
};

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * A pool of slots, which grants its waiting claims in the order `first` puts them. `perProject` keeps one
 * project from holding every slot while another project waits; while nobody else waits, it may use them
 * all. `maxPerProject` holds even then. Critical claims go before all others and have `lane` slots beyond
 * `capacity` to themselves.
 */
export const make = (options: {
  readonly capacity: number;
  readonly perProject?: number;
  /** At most this many slots per project, even while nobody else waits, so one project's stuck jobs can't hold them all. */
  readonly maxPerProject?: number;
  /** Slots beyond capacity that only critical claims take. */
  readonly lane?: number;
  readonly now?: () => number;
  /** How often a waiting claim's reason is read again, for `with`'s `onWaiting`. */
  readonly refresh?: Duration.Input;
  /** For a pool whose jobs run on this host: the host's memory, which its other such pools share (`hostGate`). */
  readonly memory?: HostGate | undefined;
  /** Where this pool's waits count, and as which queue's. */
  readonly waits?: { readonly in: Waits.Tracker; readonly as: Waits.Queue } | undefined;
}) => {
  const now = options.now ?? Date.now;
  const lane = options.lane ?? 0;
  const waiters: Array<Waiter> = [];
  const holders: Array<Holder> = [];
  /** The holder of each claim that `with` runs, for `aside`. */
  const held = new Map<Claim, Holder>();
  /** The slot each granted waiter holds, until its fiber picks it up. */
  const holding = new Map<Deferred.Deferred<void>, Holder>();
  let seq = 0;

  /** The holders that hold a slot, not those set `aside`. */
  const counted = () => holders.filter((h) => !h.aside);
  const ofProject = (project: string) => counted().filter((h) => h.project === project).length;

  const fits = (project: string) =>
    options.perProject === undefined || ofProject(project) < options.perProject;

  const under = (project: string) =>
    options.maxPerProject === undefined || ofProject(project) < options.maxPerProject;

  const gate = options.memory;

  /** Bytes of the host's memory a claim reserves in a pool with `memory`. */
  const reservation = (claim: { readonly memory?: number | null | undefined }) =>
    gate === undefined ? 0 : (claim.memory ?? gate.each);

  /** Whether the host has room for the claim (`hostGate`). */
  const roomy = (w: Claim) => {
    if (gate === undefined || w.deploy === true || gate.admitted === 0) return true;
    const live = gate.live();

    return live !== null && HostMemory.admits(live, gate.reserved, reservation(w));
  };

  const take = (claim: {
    readonly project: string;
    readonly label?: string | undefined;
    readonly critical?: boolean | undefined;
    readonly memory?: number | null | undefined;
  }) => {
    const holder: Holder = {
      project: claim.project,
      label: claim.label ?? claim.project,
      critical: claim.critical === true,
      reserves: reservation(claim),
      aside: false,
    };

    if (gate !== undefined) {
      gate.admitted++;
      gate.reserved += holder.reserves;
    }

    holders.push(holder);

    return holder;
  };

  /**
   * Whether the claim waits for an agent elsewhere, not for a slot here (`Claim.spill.elsewhere`). Runs `place`
   * has critical work, such as a step a preview waits for, do so only when it takes long.
   */
  const away = (c: Claim) => c.spill?.elsewhere?.() === true;

  /** Whether the claim is background work that nothing else waits for yet. */
  const yields = (c: Claim) =>
    c.background === true && (c.raised === undefined || !Deferred.isDoneUnsafe(c.raised));

  /**
   * Whether a claim may have a slot now: background work leaves one free and yields to the rest, critical
   * work has the lane. Critical work fills the lane first, so the lane never counts against other work.
   */
  const free = (w: Claim) => {
    if (!under(w.project)) return false;
    const running = counted();
    const regular = running.length - Math.min(lane, running.filter((h) => h.critical).length);

    // Work back from `aside` may run past capacity, which leaves the lane to critical work all the same.
    if (w.critical === true)
      return (
        running.length < options.capacity + lane || running.filter((h) => h.critical).length < lane
      );

    if (yields(w))
      return regular < options.capacity - 1 && !waiters.some((o) => !yields(o) && !away(o));

    return regular < options.capacity;
  };

  /** Whether a claim may have a slot now: a free one, and room on the host for it (`memory`). */
  const waitsForRecovery = (w: Claim) =>
    gate !== undefined && gate.recovering.size > 0 && w.deploy !== true;

  /** What a waiting claim waits for: another host's agent, this host's memory, or else a slot or its turn. */
  const reason = (w: Claim): Waits.Reason =>
    away(w) ? "agent" : free(w) && (waitsForRecovery(w) || !roomy(w)) ? "memory" : "slot";

  const eligible = (w: Claim) => free(w) && !waitsForRecovery(w) && roomy(w) && !away(w);

  /**
   * Whether `a` goes before `b` in a pool with `memory`: by priority, then a claim of a project within its
   * share before one over it, then as among the host's pools (`ahead`).
   */
  const admittedBefore = (a: Waiter, b: Waiter) =>
    rank(a) === rank(b) && fits(a.project) !== fits(b.project) ? fits(a.project) : ahead(a, b);

  /**
   * The waiting claim this pool grants next, if one may have a slot now. With `memory`, the one that goes
   * first by priority and wait age (`admittedBefore`), so this pool's own order hides none from the host's
   * other pools.
   */
  const next = (): Waiter | undefined => {
    const ready = waiters.filter(eligible);

    if (ready.length === 0) return undefined;

    if (gate !== undefined) return ready.reduce((best, w) => (admittedBefore(w, best) ? w : best));

    return first(ready, now(), fits);
  };

  /** Takes a claim out of the queue. */
  const leave = (waiter: Waiter) => {
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.left?.();
  };

  const admit = (waiter: Waiter) => {
    leave(waiter);
    holding.set(waiter.granted, take(waiter));
    Deferred.doneUnsafe(waiter.granted, Effect.void);
  };

  /** Grants what may have a slot now: this pool's claims, or with `memory`, those of all the host's pools. */
  const grant = () => {
    if (gate !== undefined) return gate.poke();

    for (let waiter = next(); waiter !== undefined; waiter = next()) admit(waiter);
  };

  const gated: Gated = { next, admit, waiting: () => waiters.filter((w) => free(w) && !away(w)) };
  gate?.pools.add(gated);

  const release = (holder: Holder) =>
    Effect.sync(() => {
      const index = holders.indexOf(holder);

      if (index < 0) return;
      holders.splice(index, 1);

      if (gate !== undefined) {
        gate.admitted--;
        gate.reserved -= holder.reserves;
      }

      // With `memory`, every pool of the host may have room now, not only this one.
      grant();
    });

  const acquire = (claim: Claim): Effect.Effect<Holder> =>
    Effect.suspend(() => {
      // With `memory`, a claim of another pool may go first (`hostGate`), so every claim queues.
      if (gate === undefined && eligible(claim) && fits(claim.project) && !waiters.some(eligible))
        return Effect.succeed(take(claim));

      const waiter: Waiter = {
        ...claim,
        claim,
        seq: gate === undefined ? seq++ : gate.queued++,
        since: claim.since ?? now(),
        granted: Deferred.makeUnsafe<void>(),
      };

      waiters.push(waiter);
      grant();

      if (options.waits !== undefined && waiters.includes(waiter))
        waiter.left = options.waits.in.begin(options.waits.as, () => reason(waiter));

      const handOver = Effect.sync(() => {
        const holder = holding.get(waiter.granted)!;
        holding.delete(waiter.granted);

        return holder;
      });

      const granted = Deferred.await(waiter.granted);

      // Once other work waits for it, the queue looks at the claim again as that work's, which waits from now on.
      const raise = Effect.sync(() => {
        waiter.since = now();
        grant();
      });

      const waited =
        yields(claim) && claim.raised !== undefined
          ? Effect.raceFirst(
              granted,
              Deferred.await(claim.raised).pipe(Effect.andThen(raise), Effect.andThen(granted)),
            )
          : granted;

      return waited.pipe(
        Effect.andThen(handOver),
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            if (waiters.includes(waiter)) {
              leave(waiter);

              // Background work may have waited only for this claim.
              return Effect.sync(grant);
            }

            // Granted just as we were interrupted: hand the slot on.
            const holder = holding.get(waiter.granted);
            holding.delete(waiter.granted);

            return holder === undefined ? Effect.void : release(holder);
          }),
        ),
      );
    });

  /** Why `claim` would wait for a slot now, or null when it would get one at once. A waiting claim counts only the claims queued before it. */
  const waitsFor = (claim: Claim): string | null => {
    const mine = waiters.find((w) => w.claim === claim);

    if (mine === undefined && eligible(claim) && fits(claim.project) && !waiters.some(eligible))
      return null;

    if (away(claim)) {
      const { to, memory = null } = claim.spill!;
      const room = memory === null ? "" : ` and room for its ${gib(memory)}`;

      // One of this host's system alone waits so when it is too large for this host.
      return `none for it while an agent of ${(to.length > 1 ? to.slice(1) : to).join(" or ")} may take it, once it has a free slot${room}`;
    }

    if (waitsForRecovery(claim)) return "a reserved build to reclaim this host's memory";
    // The waiters the queue's order puts first: critical ones, then by `before`.
    const at = now();

    const self = mine ?? {
      ...claim,
      claim,
      seq: gate === undefined ? seq : gate.queued,
      since: at,
      granted: undefined as never,
    };

    // With `memory`, in the order the pool grants them (`admittedBefore`), and the claims of the host's
    // other pools that go first for its memory (`ahead`).
    const queued =
      waiters.filter(
        (w) =>
          w !== mine &&
          !away(w) &&
          (gate !== undefined
            ? admittedBefore(w, self)
            : (w.critical === true) !== (self.critical === true)
              ? w.critical === true
              : before(w, self, at) < 0),
      ).length +
      (gate === undefined
        ? 0
        : [...gate.pools]
            .filter((pool) => pool !== gated)
            .flatMap((pool) => pool.waiting())
            .filter((w) => ahead(w, self)).length);

    // A check doesn't count the critical work in the lane, since the lane is beyond the capacity.
    const running = counted();
    const inLane = Math.min(lane, running.filter((h) => h.critical).length);

    const busy =
      claim.critical === true
        ? `${running.length} of ${options.capacity}${lane > 0 ? ` (+${lane} for deploys)` : ""} busy`
        : `${running.length - inLane} of ${options.capacity} busy${inLane > 0 ? ` (+${inLane} ${inLane === 1 ? "deploy or preview" : "deploys or previews"})` : ""}`;

    // Reasons reach pull requests' comments, so other projects' steps stay nameless.
    const others = running.filter((h) => h.project !== claim.project).length;
    const own = running.filter((h) => h.project === claim.project).map((h) => h.label);

    const who = [
      ...own.slice(0, 4),
      ...(own.length > 4 ? ["..."] : []),
      ...(others === 0 ? [] : [`${others} of other projects`]),
    ].join(", ");

    const yielding = yields(claim)
      ? "; background work starts only while another slot stays free"
      : "";

    const live = gate === undefined || !free(claim) || roomy(claim) ? undefined : gate.live();

    const memory =
      live === undefined
        ? ""
        : live === null
          ? "; the host can't read its memory, so only its first job starts"
          : live.pressure >= HostMemory.pressureLimit
            ? `; the host stalls on memory (${Math.round(live.pressure)}%)`
            : `; the host has ${gib(Math.max(0, HostMemory.room(live, gate!.reserved)))} free for its ${gib(reservation(claim))}`;

    return `${busy}${who === "" ? "" : `: ${who}`}${queued > 0 ? `; ${queued} ahead` : ""}${yielding}${memory}`;
  };

  /** Waits for a slot, telling `onWaiting` why whenever that changes, from the first moment it has to wait. */
  const reporting = (claim: Claim, onWaiting: (reason: string) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const first = waitsFor(claim);

      if (first === null) return yield* acquire(claim);
      yield* onWaiting(first);
      let shown = first;

      const follow = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(options.refresh ?? "15 seconds");
          const reason = waitsFor(claim);

          if (reason !== null && reason !== shown) {
            shown = reason;
            yield* onWaiting(reason);
          }
        }
      });

      return yield* Effect.scoped(Effect.forkScoped(follow).pipe(Effect.andThen(acquire(claim))));
    });

  return {
    /**
     * Runs `effect` in a slot. Interrupting it while it waits gives up its place in the queue. While it
     * waits, `onWaiting` hears why, again whenever the queue moves.
     */
    with: <A, E, R>(
      claim: Claim,
      effect: Effect.Effect<A, E, R>,
      onWaiting?: (reason: string) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        restore(onWaiting === undefined ? acquire(claim) : reporting(claim, onWaiting)).pipe(
          Effect.flatMap((holder) => {
            held.set(claim, holder);

            return restore(effect).pipe(
              Effect.ensuring(Effect.sync(() => held.delete(claim))),
              Effect.ensuring(release(holder)),
            );
          }),
        ),
      ),
    /**
     * Counts a job that already runs, such as one adopted after a restart, at once and even past
     * capacity, with as much of the host's memory as it reserved when it started (`memory`). Returns what
     * gives the slot back.
     */
    reserve: (project: string, label?: string, memory?: number | null) =>
      release(take({ project, label: label ?? `${project} (adopted)`, memory: memory ?? null })),
    /**
     * Runs `effect`, part of the job `with` runs for `claim`, which calls `park` once it has to wait, such
     * as for a build's reserve on an agent. From then until `effect` ends the claim holds no slot: other
     * claims take it meanwhile. Afterwards it holds its slot again at once, even past capacity, and the
     * claims that wait go only once the pool is under it again. Four rebuild drills that took turns on
     * one agent's memory held all of fleet's x86_64-linux build slots for hours while they waited (F76).
     * A disk wait can release this host's memory too. Otherwise it stays reserved: a local agent waits for
     * that room, and its hold doesn't see what the pool's other jobs reserved. One that reserved none, whose
     * agent runs elsewhere, doesn't count as the host's job meanwhile, so the host's first job still starts
     * whatever its memory (`hostGate`).
     */
    aside: <A, E, R>(
      claim: Claim,
      effect: (park: Effect.Effect<void>, build: BuildReservation) => Effect.Effect<A, E, R>,
    ) =>
      Effect.suspend(() => {
        const holder = held.get(claim);
        // Whoever calls `park` may do so late, such as Agents' `grantHolds` for a hold it read before the
        // hold ended: once `effect` ended, it parks nothing.
        let ended = false;

        const elsewhere = holder !== undefined && gate !== undefined && holder.reserves === 0;

        const park = Effect.sync(() => {
          if (holder === undefined || holder.aside || ended) return;
          holder.aside = true;

          if (elsewhere) gate.admitted--;
          grant();
        });

        let released = false;

        const restore = () => {
          if (!released || gate === undefined || holder === undefined) return;
          gate.admitted++;
          gate.reserved += holder.reserves;
          released = false;
        };

        const resume = () => {
          if (!roomy(claim)) return false;
          restore();

          return true;
        };

        const build: BuildReservation = {
          release: Effect.andThen(
            park,
            Effect.sync(() => {
              if (ended || !holder || !gate || elsewhere) return;

              if (released) {
                if (gate.recovering.delete(resume)) grant();

                return;
              }

              gate.admitted--;
              gate.reserved -= holder.reserves;
              released = true;
              grant();
            }),
          ),
          tryReserve: () => {
            if (!released || !gate) return true;
            gate.recovering.add(resume);
            grant();

            return !released;
          },
        };

        const back = Effect.sync(() => {
          ended = true;
          gate?.recovering.delete(resume);
          // Balance the outer release even when an interruption ended a disk wait.
          restore();

          if (holder === undefined || !holder.aside) return;
          holder.aside = false;

          if (elsewhere) gate.admitted++;
        });

        return effect(park, build).pipe(Effect.ensuring(back));
      }),
    usage: () => ({
      running: counted().length,
      waiting: waiters.length,
      capacity: options.capacity,
    }),
    /** Bytes of this host's memory a claim reserves here, or null in a pool without `memory`. */
    reservation: (claim: Claim) => (gate === undefined ? null : reservation(claim)),

    /**
     * Takes the waiting claims of run `owner` out of the queue at once, so no slot goes to them and none
     * counts as waiting. Their callers still wait until interrupted.
     */
    withdraw: (owner: string) => {
      for (const waiter of waiters.filter((w) => w.owner === owner)) leave(waiter);
      // Background work may have waited only for those claims.
      grant();
    },
    /**
     * Gives the waiting claim that goes first among those an agent of `platform` that runs `pools`' jobs may
     * take (`Claim.spill`), and that `fits` it by its expected memory and where it may go, to that agent:
     * takes it out of the queue and completes its signal. Returns the claim's expected memory, or null when no
     * such claim waits. An agent that takes only other systems' jobs (`othersOnly`) takes none whose own
     * platform it has. Among the projects that wait, those that run the fewest jobs on agents (`load`) go
     * first (`fairly`), as in the agents' own queue. Returns the claim's project too, which then counts.
     */
    spill: (
      platform: string,
      othersOnly = false,
      pools: ReadonlyArray<Pool> = ["trusted"],
      fits: (memory: number | null, spill: NonNullable<Claim["spill"]>) => boolean = () => true,
      load: (claim: Claim) => number = () => 0,
    ): { readonly memory: number | null; readonly project: string } | null => {
      const takers = waiters.filter(
        (w) =>
          w.spill !== undefined &&
          pools.includes(w.spill.pool) &&
          (othersOnly ? w.spill.to.slice(1) : w.spill.to).includes(platform) &&
          fits(w.spill.memory ?? null, w.spill),
      );

      const next = fairly(takers, now(), (w) => load(w.claim));

      if (next === undefined) return null;

      leave(next);
      Deferred.doneUnsafe(next.spill!.signal, Effect.void);
      // Background work may have waited only for this claim.
      grant();

      return { memory: next.spill!.memory ?? null, project: next.project };
    },
    /**
     * Hands the claims that should wait in the agents' own queue (`Claim.spill.joins`) to it: `spill` offers
     * an agent's room to what fits now, so a large job here would never get any while smaller ones come.
     */
    join: () => {
      for (const w of waiters.filter((w) => away(w) && w.spill?.joins?.() === true)) {
        leave(w);
        Deferred.doneUnsafe(w.spill!.signal, Effect.void);
      }
    },
    /** Grants what may have a slot now, such as a claim an agent elsewhere no longer may take (`elsewhere`). */
    poke: () => grant(),
    /** Where and for whom the claims waiting right now may spill (`Claim.spill`). */
    spilling: (): ReadonlyArray<{
      readonly to: ReadonlyArray<string>;
      readonly pool: Pool;
      readonly memory: number | null;
    }> =>
      waiters.flatMap((w) =>
        w.spill === undefined
          ? []
          : [{ to: w.spill.to, pool: w.spill.pool, memory: w.spill.memory ?? null }],
      ),
    /**
     * Why `claim` would wait for a slot right now, such as `3 of 3 busy: t3code-452 test-server, ...`, or
     * null when it would get one at once.
     */
    waitsFor,
  };
};

export type Slots = ReturnType<typeof make>;
