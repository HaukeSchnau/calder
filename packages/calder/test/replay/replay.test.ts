// The replay of recorded traffic through the controller's pools and agents (Replay.ts). The live run
// replays a trace cut.ts cut from the controller's dump, named by CALDER_TRACE, and prints the simulated
// waits against the recorded ones, and fails where one of the three it was built to match is more than 25% off:
//   CALDER_TRACE=/srv/agent-share/calder-redesign/traces/dec12-14.json vp test run packages/calder/test/replay --silent=false
// Without CALDER_TRACE the two live tests skip; `--reporter=verbose` prints why.
import { describe, expect, it } from "@effect/vitest";
import type { Fleet } from "./Fleet.ts";
import { december } from "./Fleet.ts";
import { agentsFirst } from "./Placement.ts";
import { replay } from "./Replay.ts";
import { error, format, perHour, type Summary, summarize } from "./Report.ts";
import { load, type Run, type Step, type Trace } from "./Trace.ts";

const minute = 60_000;

const small: Fleet = {
  system: "aarch64-linux",
  host: "controller",
  slots: { plans: 1, builds: 1, tasks: 1, actions: 1 },
  jobMemory: null,
  builders: {},
  agents: [
    {
      name: "agent",
      platform: "x86_64-linux",
      slots: 1,
      builds: 0,
      memory: null,
      each: null,
      headroom: null,
      evaluates: true,
      portableOnly: false,
      pools: ["trusted", "default-branch", "pr", "fork"],
      host: "agent",
    },
  ],
};

const step = (name: string, queued: number, runs: number, rest: Partial<Step> = {}): Step => ({
  name,
  kind: "task",
  status: "passed",
  queuedAt: queued * minute,
  startedAt: queued * minute,
  finishedAt: (queued + runs) * minute,
  expected: runs * minute,
  memory: null,
  peak: null,
  system: null,
  portable: false,
  critical: false,
  deps: [],
  ...rest,
});

const run = (id: string, steps: ReadonlyArray<Step>, rest: Partial<Run> = {}): Run => ({
  id,
  project: id.split("-")[0]!,
  event: "Push",
  pool: "default-branch",
  background: false,
  createdAt: 0,
  plannedAt: 0,
  status: "passed",
  steps,
  evaluation: null,
  ...rest,
});

const trace = (...runs: ReadonlyArray<Run>): Trace => ({ from: 0, to: 60 * minute, runs });

const waits = (t: Trace, fleet: Fleet = small) =>
  Object.fromEntries(
    replay(t, fleet).outcomes.map((o) => [
      `${o.run.id} ${o.step.name}`,
      (o.startedAt - o.queuedAt) / minute,
    ]),
  );

describe("replay", () => {
  it("queues a build behind the one that holds the controller's only build slot", () => {
    const t = trace(
      run("a-1", [step("build", 0, 10, { kind: "build" })]),
      run("b-1", [step("build", 1, 5, { kind: "build" })]),
    );

    expect(waits(t)).toEqual({ "a-1 build": 0, "b-1 build": 9 });
  });

  it("queues a step as long after its dependency ended as it did, and only once it ended", () => {
    // The setup waits 4 minutes behind a-1's check for the one task slot. The test queued as the setup
    // ended and the lint 3 minutes after, so they queue that much later here; the build queued before
    // then and waits for the setup to end.
    const t = trace(
      run("a-1", [step("check", 0, 4)]),
      run("b-1", [
        step("install", 0, 2, { kind: "setup" }),
        step("test", 2, 1, { deps: ["install"] }),
        step("lint", 5, 1, { deps: ["install"] }),
        step("late", 1, 1, { kind: "build", deps: ["install"] }),
      ]),
    );

    const queued = Object.fromEntries(
      replay(t, small).outcomes.map((o) => [o.step.name, o.queuedAt / minute]),
    );

    expect(waits(t)).toEqual({
      "a-1 check": 0,
      "b-1 install": 4,
      "b-1 test": 0,
      "b-1 lint": 0,
      "b-1 late": 5,
    });
    expect(queued).toMatchObject({ test: 6, lint: 9 });
  });

  it("sends a portable task to a free agent, and one that finds it busy to the agent once it frees up", () => {
    // b-1's task finds the agent busy, so it waits for the controller's slot, which an agent elsewhere
    // keeps it from for `agentsFirst`; the agent's free slot reaches it within a round of the spill loop.
    const t = trace(
      run("a-1", [step("test", 0, 10, { portable: true })]),
      run("b-1", [step("test", 1, 3, { portable: true })]),
    );

    const replayed = replay(t, small).outcomes;
    const b = replayed.find((o) => o.run.id === "b-1")!;

    expect(replayed.map((o) => o.on)).toEqual(["agent", "agent"]);
    expect(b.startedAt - b.queuedAt - 9 * minute).toBeGreaterThanOrEqual(0);
    expect(b.startedAt - b.queuedAt - 9 * minute).toBeLessThanOrEqual(5_000);
  });

  it("sends a task for another system to an agent of that system, never to the controller's slots", () => {
    const t = trace(run("a-1", [step("test", 0, 3, { system: "x86_64-linux" })]));

    expect(replay(t, small).outcomes.map((o) => o.on)).toEqual(["agent"]);
  });

  it("leaves an agent that admits by its host's memory less room while its jobs hold memory", () => {
    // Each task is expected to hold 3 GiB and holds 6: beside a-1's, the host has 4 GiB free, which a-1's
    // reservation and b-1's 3 GiB outgrow, so b-1 waits for a-1 though the agent has a free slot.
    const gib = 1024 ** 3;

    const fleet: Fleet = {
      ...small,
      agents: [{ ...small.agents[0]!, slots: 2, memory: 10 * gib, headroom: gib }],
    };

    const memory = { portable: true, memory: 3 * gib, peak: 6 * gib };

    const t = trace(
      run("a-1", [step("test", 0, 10, memory)]),
      run("b-1", [step("test", 1, 1, memory)]),
    );

    const b = replay(t, fleet).outcomes.find((o) => o.run.id === "b-1")!;

    expect(b.on).toBe("agent");
    expect(b.startedAt - b.queuedAt - 9 * minute).toBeGreaterThanOrEqual(0);
    expect(b.startedAt - b.queuedAt - 9 * minute).toBeLessThanOrEqual(10_000);
  });

  it("gives a portable task the controller's slot once it waited for agents for agentsFirst", () => {
    const t = trace(
      run("a-1", [step("test", 0, 60, { portable: true })]),
      run("b-1", [step("test", 1, 3, { portable: true })]),
    );

    const b = replay(t, small).outcomes.find((o) => o.run.id === "b-1")!;

    expect(b.on).toBe("tasks");
    expect(b.startedAt - b.queuedAt).toBeCloseTo(agentsFirst, -4);
  });

  it("runs a run's evaluation on the agent before its builds, and counts it as the evaluating build's start", () => {
    // closure evaluates the run for 3 minutes, then builds for 1 once bundle, which it turned out to use,
    // ended; bundle waits for the evaluation and then for nothing.
    const t = trace(
      run(
        "a-1",
        [
          step("closure", 0, 6, { kind: "build", deps: ["bundle"] }),
          step("bundle", 0, 2, { kind: "build", startedAt: 3 * minute, finishedAt: 5 * minute }),
        ],
        {
          evaluation: {
            step: "closure",
            queuedAt: 0,
            startedAt: 0,
            finishedAt: 3 * minute,
            memory: null,
            peak: null,
            critical: false,
            build: 5 * minute,
          },
        },
      ),
    );

    const replayed = replay(t, small).outcomes;
    const closure = replayed.find((o) => o.step.name === "closure")!;
    const bundle = replayed.find((o) => o.step.name === "bundle")!;

    expect(closure).toMatchObject({
      startedAt: 0,
      finishedAt: 6 * minute,
      on: "agent, then builds",
    });
    expect(bundle).toMatchObject({ startedAt: 3 * minute, finishedAt: 5 * minute, on: "builds" });
  });

  it("holds an evaluation's own memory on an agent that admits by its host's, not its build's", () => {
    // The evaluation holds 1 GiB of the agent's 10 and its build 8: b-1's task fits beside the evaluation
    // at once, and wouldn't beside the build.
    const gib = 1024 ** 3;

    const fleet: Fleet = {
      ...small,
      agents: [{ ...small.agents[0]!, slots: 2, memory: 10 * gib, headroom: gib }],
    };

    const t = trace(
      run("a-1", [step("closure", 0, 10, { kind: "build", peak: 8 * gib })], {
        evaluation: {
          step: "closure",
          queuedAt: 0,
          startedAt: 0,
          finishedAt: 10 * minute,
          memory: gib,
          peak: gib,
          critical: false,
          build: null,
        },
      }),
      run("b-1", [step("test", 1, 1, { portable: true, memory: 3 * gib, peak: 3 * gib })]),
    );

    const b = replay(t, fleet).outcomes.find((o) => o.run.id === "b-1")!;

    expect(b.on).toBe("agent");
    expect(b.startedAt - b.queuedAt).toBeLessThanOrEqual(10_000);
  });

  it("refuses a trace whose steps or evaluation name a step it lacks, and names it", () => {
    const t = trace(
      run("a-1", [step("test", 0, 1, { deps: ["install"] })]),
      run("b-1", [step("bundle", 0, 1, { kind: "build" })], {
        evaluation: {
          step: "closure",
          queuedAt: 0,
          startedAt: 0,
          finishedAt: minute,
          memory: null,
          peak: null,
          critical: false,
          build: null,
        },
      }),
    );

    expect(() => replay(t, small)).toThrow(
      "the trace lacks steps its runs name:\na-1: test needs install\nb-1: its evaluation runs as the job of build closure",
    );
  });

  it("reports waits per hour of running and fleet's pull requests from plan to their last build", () => {
    const t = trace(
      run(
        "fleet-1",
        [
          step("a", 0, 30, { kind: "build", startedAt: 30 * minute, finishedAt: 60 * minute }),
          step("b", 0, 30, { kind: "build", startedAt: 30 * minute, finishedAt: 60 * minute }),
        ],
        { event: "PullRequest", pool: "pr" },
      ),
    );

    const summary = summarize(t, replay(t, small).outcomes);
    const builds = summary.kinds.get("build")!;

    // Recorded, both waited 30 minutes for 30 of running; here b waits for a's slot.
    expect(perHour(builds, "recorded")).toBe(1);
    expect(perHour(builds, "simulated")).toBe(0.5);
    expect(summary.fleetPlanToLastBuild).toEqual({ runs: 1, recorded: 30, simulated: 30 });
  });
});

const path = process.env.CALDER_TRACE;
const noTrace = "no trace: set CALDER_TRACE to a trace cut.ts cut, as the command at the top does";

/** How far off the recorded waits the replay may be: the bar it was built to. */
const bar = 0.25;

// The replay takes 2 s on dev-hauke and up to 20 s on a loaded srv-2.
const timeout = 120_000;

describe("12 to 14 Dec", () => {
  let replayed: { readonly summary: Summary; readonly seconds: number } | undefined;

  const live = () => {
    if (replayed !== undefined) return replayed;
    const recorded = load(path!);
    const started = performance.now();
    const { outcomes, ticks } = replay(recorded, december);
    const seconds = (performance.now() - started) / 1000;
    const summary = summarize(recorded, outcomes);

    console.log(
      `${format(summary)}\nreplayed ${outcomes.length} steps on ${ticks} timers in ${seconds.toFixed(1)} s`,
    );

    replayed = { summary, seconds };

    return replayed;
  };

  it(
    "replays the window in under a minute",
    (ctx) => {
      if (path === undefined) return ctx.skip(noTrace);
      const { summary, seconds } = live();

      expect(summary.unfinished).toBe(0);
      expect(seconds).toBeLessThan(60);
    },
    timeout,
  );

  it(
    `misses the recorded build and task waits and fleet's median by at most ${bar * 100}%`,
    (ctx) => {
      if (path === undefined) return ctx.skip(noTrace);
      const { summary } = live();
      const off = (w: { recorded: number; simulated: number }) => error(w.recorded, w.simulated);

      // Both sides of a wait per hour of running divide by the same recorded running time.
      const errors = {
        build: off(summary.kinds.get("build")!),
        task: off(summary.kinds.get("task")!),
        fleet: off(summary.fleetPlanToLastBuild),
      };

      expect(Object.entries(errors).filter(([, e]) => !(Math.abs(e) <= bar))).toEqual([]);
    },
    timeout,
  );
});
