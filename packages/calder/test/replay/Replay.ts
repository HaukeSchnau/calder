import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as Agents from "#/controller/Agents.ts";
import { evaluatorWait } from "#/controller/Jobs.ts";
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
 * The steps a run's dependencies and evaluation name that the trace lacks: a step that waits for one would
 * never queue, and its run would end short without saying why.
 */
const unlinked = (trace: Trace) =>
  trace.runs.flatMap((run) => {
    const kinds = new Map(run.steps.map((s) => [s.name, s.kind]));
    const evaluates = run.evaluation?.step;

    return [
      ...run.steps.flatMap((s) =>
        s.deps.filter((d) => !kinds.has(d)).map((d) => `${run.id}: ${s.name} needs ${d}`),
      ),
      ...(evaluates === undefined || kinds.get(evaluates) === "build"
        ? []
        : [`${run.id}: its evaluation runs as the job of build ${evaluates}`]),
    ];
  });

/**
 * Plays the trace's steps into the controller's pools (Slots) and agents (Agents) of `fleet`, on a clock
 * that jumps from event to event: each step queues when it did, or as long after its dependencies ended
 * as it did, goes where the controller would send it (Placement), and holds its slot as long as its job
 * took. A run's build evaluation, where the trace has one, runs on an agent that evaluates before its
 * builds take slots. The controller's journal, workflow and workers aren't part of it. Returns the steps
 * that ran, and the timers it took.
 */
export const replay = (trace: Trace, fleet: Fleet) => {
  const missing = unlinked(trace);

  if (missing.length > 0)
    throw new Error(`the trace lacks steps its runs name:\n${missing.join("\n")}`);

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
      evaluations: Slots.make({
        capacity: fleet.slots.evaluations ?? fleet.slots.plans,
        maxPerProject: 1,
        now,
      }),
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

    // Each agent connects once, so its index serves as the socket its RPC client would get.
    for (const [socket, agent] of fleet.agents.entries()) {
      const auth = { token: agentToken(key, agent.name), name: agent.name };
      // What CI may reach of its host's memory, less what its running jobs hold.
      let held = 0;
      const room = () => ({ free: (agent.memory ?? 0) - held, pressure: 0 });

      const work = (id: string) =>
        Effect.gen(function* () {
          const job = jobs.get(id)!;
          held += job.peak;
          yield* Effect.sleep(job.ms);
          held -= job.peak;
          yield* agents.exited(auth, id, 0);
        });

      yield* agents
        .connect(
          auth,
          {
            ...agent,
            running: [],
            build: "replay",
            compatibility,
            reachesHosts: true,
            ...(agent.headroom === null ? {} : { reach: agent.memory, room: room() }),
          },
          socket,
        )
        .pipe(
          Stream.runForEach((order) =>
            order._tag === "Start" ? Effect.forkChild(work(order.job)) : Effect.void,
          ),
          Effect.orDie,
          Effect.forkChild,
        );

      if (agent.headroom !== null)
        yield* Effect.sleep(offerEvery).pipe(
          Effect.andThen(Effect.suspend(() => agents.offer(auth, agent.slots, room()))),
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
      {
        peak = step.peak,
        ...options
      }: {
        readonly wait: boolean;
        readonly also?: ReadonlyArray<string>;
        readonly build?: string;
        readonly evaluation?: boolean;
        readonly within?: Duration.Input;
        readonly memory?: number | null;
        /** The most memory the job held; the step's own peak by default. */
        readonly peak?: number | null;
      },
    ) =>
      Effect.gen(function* () {
        const id = `${run.id}/${step.name}/${attempts++}`;
        jobs.set(id, { ms, peak: peak ?? 0 });
        let ran = null as Ran | null;

        yield* agents.run({ id, token: id }, platform, {
          ...options,
          pool: run.pool,
          rank: claim,
          onPlaced: (agent) =>
            Effect.sync(() => {
              ran = { startedAt: now(), on: agent };
            }),
        });

        jobs.delete(id);

        return ran;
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
     * build's own job, if it built, once the builds it turned out to use ended (`uses`); it settles only
     * once they ended, also when it built nothing.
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
            within: evaluatorWait,
            memory,
            peak: evaluation.peak,
          }),
        )) ?? {
          startedAt: yield* local(slots.evaluations, claimOf(run, step, { expected: 0 }), ms),
          on: "evaluations",
        };

        yield* Deferred.succeed(done, now());
        yield* uses;

        if (evaluation.build === null) return ran;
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
        const systems = step.portable ? ["x86_64-linux"] : [];

        const here =
          step.kind === "task" && step.critical && (run.pool === "pr" || run.pool === "fork");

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

    const until = (at: number) => Effect.suspend(() => Effect.sleep(Math.max(0, at - now())));

    const latest = (all: ReadonlyArray<Deferred.Deferred<number>>) =>
      Effect.forEach(all, Deferred.await).pipe(Effect.map((times) => Math.max(0, ...times)));

    const ends: Array<Deferred.Deferred<number>> = [];

    for (const run of trace.runs) {
      const steps = new Map(
        run.steps.map((step) => [step.name, { step, end: Deferred.makeUnsafe<number>() }]),
      );

      const evaluated = Deferred.makeUnsafe<number>();

      const execute = (step: Step): Effect.Effect<Ran> =>
        step.name === run.evaluation?.step
          ? evaluate(
              run,
              step,
              run.evaluation,
              evaluated,
              latest(
                step.deps.flatMap((d) => {
                  const dep = steps.get(d)!;

                  return dep.step.kind === "build" ? [dep.end] : [];
                }),
              ),
            )
          : step.kind === "build"
            ? build(run, step, step.finishedAt - step.startedAt)
            : step.kind === "task" || step.kind === "setup"
              ? task(run, step)
              : step.kind === "action"
                ? local(slots.actions, claimOf(run, step), step.finishedAt - step.startedAt).pipe(
                    Effect.map((startedAt) => ({ startedAt, on: "actions" })),
                  )
                : // A host's reconciler deploys it through the host's agent, in no slot (Hosts.ts).
                  Effect.sync(now).pipe(
                    Effect.tap(() => Effect.sleep(step.finishedAt - step.startedAt)),
                    Effect.map((startedAt) => ({ startedAt, on: "deploys" })),
                  );

      /**
       * Queues the step as it queued, or, where it queued once its dependencies ended, as long after
       * they ended here; it takes a slot only once they ended. A build that doesn't evaluate counts its
       * run's evaluation among them. The one that does evaluates before the builds it turned out to use
       * ended: the plan didn't know them (Runs.ts `step`'s `uses`).
       */
      const drive = (step: Step, end: Deferred.Deferred<number>) =>
        Effect.gen(function* () {
          const evaluates = step.name === run.evaluation?.step;

          const deps = [
            ...step.deps
              .map((d) => steps.get(d)!)
              .filter((d) => !evaluates || d.step.kind !== "build")
              .map((d) => ({ end: d.end, finishedAt: d.step.finishedAt })),
            ...(run.evaluation !== null && step.kind === "build" && !evaluates
              ? [{ end: evaluated, finishedAt: run.evaluation.finishedAt }]
              : []),
          ];

          const last = Math.max(Number.NEGATIVE_INFINITY, ...deps.map((d) => d.finishedAt));
          const ended = latest(deps.map((d) => d.end));

          // The evaluating build arrives when its evaluation asked for an agent: its own `queuedAt` may
          // be a retry's later stamp.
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

          const { startedAt, on } = yield* execute(step);
          outcomes.push({ run, step, queuedAt, startedAt, finishedAt: now(), on });
          yield* Deferred.succeed(end, now());
        });

      for (const { step, end } of steps.values()) {
        ends.push(end);
        yield* Effect.forkChild(drive(step, end));
      }
    }

    yield* Effect.raceFirst(
      Effect.forEach(ends, Deferred.await, { discard: true }),
      until(trace.to + grace),
    );
  });

  const { exit, ticks } = Virtual.run(program, start);

  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);

  return { outcomes, ticks };
};
