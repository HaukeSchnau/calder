import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Agents from "#/controller/Agents.ts";
import * as Slots from "#/controller/Slots.ts";
import { agentToken } from "#/Keys.ts";
import { compatibility } from "#/Protocol.ts";
import type { Fleet } from "./Fleet.ts";
import * as Placement from "./Placement.ts";
import type { Evaluation, Run, Step, Trace } from "./Trace.ts";
import * as Virtual from "./Virtual.ts";

/** A step as the replay ran it. */
export interface Outcome {
  readonly run: Run;
  readonly step: Step;
  readonly queuedAt: number;
  /** When its first job started: for the build that evaluates its run, the evaluation, as the dump has it. */
  readonly startedAt: number;
  readonly finishedAt: number;
  /** Where its jobs ran: one of the controller's pools, such as `builds`, or an agent. */
  readonly on: string;
}

interface Ran {
  readonly startedAt: number;
  readonly on: string;
}

/** How often an agent that admits by its host's memory says it (Agent.ts `reportEvery`). */
const offerEvery = "5 seconds";

/** How often agents' free slots go to the tasks waiting for the controller's (Runs.ts `SpillEvery`). */
const spillEvery = "5 seconds";

/** How long past the trace's end the replay waits for the steps still running before it gives up on them. */
const grace = 24 * 3_600_000;

/**
 * Plays the trace's steps into the controller's pools (Slots) and agents (Agents) of `fleet`, on a clock
 * that jumps from event to event: each step queues when it did, or as long after its dependencies ended
 * as it did, goes where the controller would send it (Placement), and holds its slot as long as its job
 * took. A run's build evaluation, where the trace has one, runs on an agent that evaluates before its
 * builds take slots. The controller's journal, workflow and workers aren't part of it. Returns the steps
 * that ran, and the timers it took.
 */
export const replay = (trace: Trace, fleet: Fleet) => {
  const start = Math.min(...trace.runs.map((r) => r.createdAt));
  const outcomes: Array<Outcome> = [];

  const program = Effect.gen(function* () {
    const clock = yield* Clock.clockWith(Effect.succeed);
    const now = () => clock.currentTimeMillisUnsafe();
    const key = "replay";
    const agents = Agents.make(key);
    const lane = 1;

    // Runs.ts layerCore's pools.
    const slots = {
      evaluations: Slots.make({ capacity: fleet.slots.plans, maxPerProject: 1, now }),
      builds: Slots.make({ capacity: fleet.slots.builds, lane, now }),
      tasks: Slots.make({
        capacity: fleet.slots.tasks,
        perProject: Math.max(1, fleet.slots.tasks - 1),
        lane,
        now,
      }),
      actions: Slots.make({ capacity: fleet.slots.actions, lane, now }),
      agents: Slots.make({ capacity: 64, now }),
      agentBuilds: Slots.make({ capacity: Number.POSITIVE_INFINITY, now }),
      remoteBuilds: new Map<string, Slots.Slots>(),
    };

    /** Runs.ts `buildSlots`. */
    const buildSlots = (system: string | null) => {
      if (system === null || system === fleet.system) return slots.builds;

      const pool =
        slots.remoteBuilds.get(system) ??
        Slots.make({
          capacity: fleet.slots.builds * Math.max(1, fleet.builders[system] ?? 0),
          lane,
          now,
        });

      slots.remoteBuilds.set(system, pool);

      return pool;
    };

    const placement = Placement.make(fleet, agents.usage, agents.load, now);

    const jobs = new Map<string, { readonly ms: number; readonly peak: number }>();
    const held = new Map<string, number>();

    for (const agent of fleet.agents) {
      const auth = { token: agentToken(key, agent.name), name: agent.name };

      const room = () => ({ free: (agent.memory ?? 0) - (held.get(agent.name) ?? 0), pressure: 0 });

      const work = (id: string) =>
        Effect.gen(function* () {
          const job = jobs.get(id)!;
          held.set(agent.name, (held.get(agent.name) ?? 0) + job.peak);
          yield* Effect.sleep(job.ms);
          held.set(agent.name, held.get(agent.name)! - job.peak);
          yield* agents.exited(auth, id, 0);
        });

      yield* agents
        .connect(auth, {
          platform: agent.platform,
          slots: agent.slots,
          running: [],
          build: "replay",
          compatibility,
          evaluates: agent.evaluates,
          portableOnly: agent.portableOnly,
          reachesHosts: true,
          pools: agent.pools,
          memory: agent.memory,
          each: agent.each,
          host: agent.host,
          builds: agent.builds,
          ...(agent.headroom === null
            ? {}
            : { headroom: agent.headroom, reach: agent.memory, room: room() }),
        })
        .pipe(
          Stream.runForEach((order) =>
            order._tag === "Start" ? Effect.forkChild(work(order.job)) : Effect.void,
          ),
          Effect.orDie,
          Effect.forkChild,
        );

      if (agent.headroom !== null)
        yield* Effect.sleep(offerEvery).pipe(
          Effect.andThen(agents.offer(auth, agent.slots, room())),
          Effect.forever,
          Effect.orDie,
          Effect.forkChild,
        );
    }

    // Every agent is there before the first step queues, as when the window opens on a running fleet.
    while (agents.usage().filter((a) => a.connected).length < fleet.agents.length)
      yield* Effect.yieldNow;

    yield* Effect.sync(() => placement.spill(slots.tasks)).pipe(
      Effect.andThen(Effect.sleep(spillEvery)),
      Effect.forever,
      Effect.forkChild,
    );

    const local = (pool: Slots.Slots, claim: Slots.Claim, ms: number) =>
      pool.with(claim, Effect.sync(now).pipe(Effect.tap(() => Effect.sleep(ms))));

    let attempts = 0;

    /**
     * Runs a job of `ms` on an agent (Agents `run`), as Jobs.ts's agent mode asks for it, returning where
     * and when it started, or null when no agent took it: with `wait` false, none had room at once.
     */
    const remote = (
      run: Run,
      step: Step,
      claim: Slots.Claim,
      platform: string,
      ms: number,
      options: {
        readonly wait: boolean;
        readonly also?: ReadonlyArray<string>;
        readonly build?: string;
        readonly evaluation?: boolean;
        readonly memory?: number | null;
        /** The most memory the job held; the step's own peak by default. */
        readonly peak?: number | null;
      },
    ) =>
      Effect.gen(function* () {
        const id = `${run.id}/${step.name}/${attempts++}`;
        jobs.set(id, { ms, peak: (options.peak === undefined ? step.peak : options.peak) ?? 0 });
        let ran = null as Ran | null;

        const code = yield* agents.run({ id, token: id }, platform, {
          pool: run.pool,
          wait: options.wait,
          also: options.also ?? [],
          ...(options.build === undefined ? {} : { build: options.build }),
          evaluation: options.evaluation === true,
          memory: options.memory ?? null,
          rank: claim,
          onPlaced: (agent) =>
            Effect.sync(() => {
              ran = { startedAt: now(), on: agent };
            }),
        });

        jobs.delete(id);

        return code === -2 ? null : ran;
      });

    /** Runs.ts `execute`'s claim. */
    const claimOf = (run: Run, step: Step, extra: Partial<Slots.Claim> = {}): Slots.Claim => ({
      project: run.project,
      expected: step.kind === "setup" ? 0 : step.expected,
      run: run.createdAt,
      background: run.background,
      critical: step.critical,
      label: `${run.id} ${step.name}`,
      owner: run.id,
      ...extra,
    });

    /**
     * A build job of `ms` where Runs.ts's build branch sends it (3750-3899): an agent that builds its
     * system, or here.
     */
    const build = (run: Run, step: Step, ms: number) =>
      Effect.gen(function* () {
        const claim = claimOf(run, step, { memory: null });
        const where = placement.builder(run.pool, step.system);

        if (where !== null) {
          const taken = yield* slots.agentBuilds.with(
            claim,
            remote(run, step, claim, step.system ?? fleet.system, ms, {
              wait: where === "wait",
              build: `${run.id}/${step.name}`,
            }),
          );

          if (taken !== null) return taken;
        }

        const pool = buildSlots(step.system);

        return {
          startedAt: yield* local(pool, claim, ms),
          on: pool === slots.builds ? "builds" : `builds for ${step.system}`,
        };
      });

    /**
     * The run's evaluation as Runs.ts `evaluateBuilds` places it (2887-2950): on an agent that evaluates,
     * in its pool, ranked as expected to take no time, or here where none is around. Then the evaluating
     * build's own job, if it built, once the builds it turned out to use ended (`uses`).
     */
    const evaluate = (
      run: Run,
      step: Step,
      evaluation: Evaluation,
      done: Deferred.Deferred<number>,
      uses: Effect.Effect<unknown>,
    ) =>
      Effect.gen(function* () {
        const memory = evaluation.memory ?? Number.MAX_SAFE_INTEGER;
        const claim = claimOf(run, step, { expected: 0, critical: evaluation.critical, memory });
        const ms = evaluation.finishedAt - evaluation.startedAt;

        const ran = (yield* slots.agents.with(
          claim,
          remote(run, step, claim, fleet.system, ms, {
            wait: true,
            evaluation: true,
            memory,
            peak: evaluation.peak,
          }),
        )) ?? {
          startedAt: yield* local(slots.evaluations, claimOf(run, step, { expected: 0 }), ms),
          on: "evaluations",
        };

        yield* Deferred.succeed(done, now());

        if (evaluation.build === null) return ran;
        yield* uses;
        const built = yield* build(run, step, step.finishedAt - evaluation.build);

        return { startedAt: ran.startedAt, on: `${ran.on}, then ${built.on}` };
      });

    /**
     * A task or setup where Runs.ts `placed` (1922-1968) sends it, again after an agent took it from the
     * queue here or none took it when it was offloaded. Its retries after a lost or dead job aren't part of it.
     */
    const task = (run: Run, step: Step) =>
      Effect.gen(function* () {
        const ms = step.finishedAt - step.startedAt;
        const here = step.critical && (run.pool === "pr" || run.pool === "fork");
        const systems = step.portable ? ["x86_64-linux"] : [];

        let p = placement.place(
          run.pool,
          step.system,
          here,
          systems,
          true,
          step.memory,
          now() + Placement.agentsFirst,
        );

        while (true) {
          const claim = claimOf(run, step, {
            memory: p.memory,
            ...(p.spill === undefined ? {} : { spill: p.spill }),
          });

          if (p.remote) {
            const taken = yield* slots.agents.with(
              claim,
              remote(run, step, claim, p.platform ?? fleet.system, ms, {
                wait: !p.offload,
                also: p.systems,
                memory: p.memory,
              }),
            );

            if (taken !== null) return taken;
            p = placement.place(run.pool, step.system, here, systems, false, step.memory, p.until);
            continue;
          }

          const spilled = p.spill === undefined ? Effect.never : Deferred.await(p.spill.signal);

          const ran = yield* Effect.raceFirst(
            local(slots.tasks, claim, ms).pipe(Effect.map((startedAt) => ({ startedAt }))),
            spilled.pipe(Effect.as(null)),
          );

          if (ran !== null) return { startedAt: ran.startedAt, on: "tasks" };
          p = placement.place(run.pool, step.system, here, systems, true, step.memory, p.until);
        }
      });

    const ends = new Map<string, Deferred.Deferred<number>>();
    const endOf = (run: Run, step: string) => ends.get(`${run.id}\0${step}`)!;
    /** When each run's evaluation ended, by run. */
    const evaluated = new Map<string, Deferred.Deferred<number>>();

    for (const run of trace.runs) {
      for (const step of run.steps) ends.set(`${run.id}\0${step.name}`, Deferred.makeUnsafe());

      if (run.evaluation !== null) evaluated.set(run.id, Deferred.makeUnsafe());
    }

    const latest = (all: ReadonlyArray<Deferred.Deferred<number>>) =>
      Effect.forEach(all, Deferred.await).pipe(Effect.map((times) => Math.max(0, ...times)));

    const kindOf = (run: Run, name: string) => run.steps.find((s) => s.name === name)!.kind;

    const execute = (run: Run, step: Step): Effect.Effect<Ran> =>
      step.name === run.evaluation?.step
        ? evaluate(
            run,
            step,
            run.evaluation,
            evaluated.get(run.id)!,
            latest(step.deps.filter((d) => kindOf(run, d) === "build").map((d) => endOf(run, d))),
          )
        : step.kind === "build"
          ? build(run, step, step.finishedAt - step.startedAt)
          : step.kind === "task" || step.kind === "setup"
            ? task(run, step)
            : local(
                slots.actions,
                claimOf(run, step, { deploy: step.kind === "deploy" }),
                step.finishedAt - step.startedAt,
              ).pipe(Effect.map((startedAt) => ({ startedAt, on: "actions" })));

    const until = (at: number) => Effect.suspend(() => Effect.sleep(Math.max(0, at - now())));

    /**
     * Queues the step as it queued, or, where it queued once its dependencies ended, as long after they
     * ended here; it takes a slot only once they ended. A build that doesn't evaluate counts its run's
     * evaluation among them. The one that does evaluates before the builds it turned out to use ended: the
     * plan didn't know them (Runs.ts `step`'s `uses`).
     */
    const drive = (run: Run, step: Step) =>
      Effect.gen(function* () {
        const byName = new Map(run.steps.map((s) => [s.name, s]));
        const evaluates = step.name === run.evaluation?.step;

        const deps = [
          ...step.deps
            .filter((d) => !evaluates || byName.get(d)!.kind !== "build")
            .map((d) => ({ end: endOf(run, d), finishedAt: byName.get(d)!.finishedAt })),
          ...(run.evaluation !== null && step.kind === "build" && !evaluates
            ? [{ end: evaluated.get(run.id)!, finishedAt: run.evaluation.finishedAt }]
            : []),
        ];

        const last = Math.max(Number.NEGATIVE_INFINITY, ...deps.map((d) => d.finishedAt));
        const ended = latest(deps.map((d) => d.end));

        // The evaluating build arrives when its evaluation asked for an agent: its own `queuedAt` may be a
        // retry's later stamp.
        const asked = evaluates ? run.evaluation!.queuedAt : step.queuedAt;
        let arrives = asked;

        if (deps.length > 0 && asked >= last) {
          arrives = (yield* ended) + (asked - last);
          yield* until(arrives);
        } else {
          yield* until(arrives);
          yield* ended;
        }

        const queuedAt = step.queuedAt + (arrives - asked);

        const { startedAt, on } = yield* execute(run, step);
        outcomes.push({ run, step, queuedAt, startedAt, finishedAt: now(), on });
        yield* Deferred.succeed(endOf(run, step.name), now());
      });

    yield* Effect.forEach(
      trace.runs.flatMap((run) => run.steps.map((step) => drive(run, step))),
      (d) => Effect.forkChild(d),
      { discard: true },
    );

    yield* Effect.raceFirst(
      Effect.forEach([...ends.values()], Deferred.await, { discard: true }),
      until(trace.to + grace),
    );
  });

  const { ticks } = Virtual.run(program, start);

  return { outcomes, ticks };
};
