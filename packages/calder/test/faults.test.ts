import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { RunsCore } from "#/controller/Runs.ts";
import * as Workflow from "#/controller/Workflow.ts";
import { m1, type Outcome, type Scenario, setup, simulate, storePath, task } from "./faults.ts";
import { insertRun, insertStep } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const push = { _tag: "Push", branch: "main" } as const;

const pullRequest = {
  _tag: "PullRequest",
  number: 7,
  base: "main",
  head: "feature",
  fork: false,
} as const;

let outputs = 0;

/**
 * A push that checks, builds its app on m1 and deploys, a pull request whose lint has the push's key, and
 * a newer push whose migration takes the project's lease beside the first push's deploy. srv-2 has a slot
 * for every job, so the two leased steps start together and one waits for the other.
 */
const sweep: Scenario = {
  runs: [
    {
      id: "app-2",
      event: push,
      steps: [
        task("lint"),
        task("test", { needs: ["lint"], outputs: ["report"] }),
        task("ios", { needs: ["lint"], platform: "aarch64-darwin" }),
        task("deploy", { lease: true, neverReuse: true }),
      ],
    },
    { id: "app-3", event: pullRequest, steps: [task("lint")] },
    {
      id: "app-4",
      event: push,
      steps: [task("lint"), task("migrate", { lease: true, neverReuse: true })],
    },
  ],
  tasks: 6,
  agents: [m1],
  // Every worker's output is a path of its own, as a build of new inputs would be.
  outputs: (step) => (step === "test" ? { report: storePath(`report-${++outputs}`) } : undefined),
  duration: (step) => (step === "deploy" || step === "migrate" ? 80 : 20),
};

/**
 * The statements at which a run's state moves on: a step, a result, a run, a lease or a journaled job
 * changes, or commits.
 */
const boundary =
  /^\s*(update steps set\s+status|insert into results|update runs|insert or replace into lease_holders|delete from lease_holders|insert into lease_steps|insert into jobs|update jobs set (placed|result)|delete from jobs|commit)/i;

/** The sweep without faults, then with the controller killed after each step boundary that run passed. */
const sweeps = Effect.gen(function* () {
  const clean = yield* simulate(sweep);
  // The two leased steps wait for each other, and the push's test makes the report.
  expect(clean.contended.length).toBeGreaterThan(0);
  expect(clean.steps.get("app-2 test")).toBe("passed");

  // Each boundary as the how-manieth statement with its text, which holds however the runs interleave.
  const counted = new Map<string, number>();

  const points = clean.statements.flatMap((sql) => {
    const seen = (counted.get(sql) ?? 0) + 1;
    counted.set(sql, seen);

    return boundary.test(sql) ? [{ sql, seen }] : [];
  });

  expect(points.length).toBeGreaterThan(20);

  const killed = yield* Effect.forEach(points, (point) =>
    simulate({
      ...sweep,
      faults: {
        kill: ({ sql, seen }) => (sql === point.sql && seen === point.seen ? "after" : undefined),
      },
    }),
  );

  // A replay whose runs interleave otherwise may not reach its point, and runs to its end unharmed.
  expect(killed.filter((o) => o.controllers === 2).length).toBeGreaterThan(points.length / 2);
  // One dies between journaling a worker's result and answering the worker.
  expect(killed.some((o) => o.killed.some((at) => /^\d+: update jobs set result/i.test(at)))).toBe(
    true,
  );

  return { clean, killed: [clean, ...killed] };
}).pipe(Effect.cached, Effect.runSync);

const violated = (outcomes: ReadonlyArray<Outcome>, invariants: ReadonlyArray<string>) =>
  outcomes.flatMap((outcome) =>
    outcome.violations
      .filter((v) => invariants.includes(v.invariant))
      .map((v) => `killed after ${outcome.killed.join(", ")}: ${v.invariant}: ${v.detail}`),
  );

/** Kills the first controller after the first statement that matches `statement`. */
const once = (statement: RegExp) => {
  let killed = false;

  return ({ sql }: { readonly sql: string }) => {
    if (killed || !statement.test(sql)) return undefined;
    killed = true;

    return "after" as const;
  };
};

describe("the controller killed at a step boundary", () => {
  it.live(
    "ends every run, loses no worker and gives each lease one holder",
    () =>
      Effect.gen(function* () {
        const { killed } = yield* sweeps;
        expect(violated(killed, ["unended", "lost", "lease"])).toEqual([]);
      }),
    120_000,
  );

  // A task looks for its key's result and marks the key in flight in separate steps, and waits for its
  // setups in between: the pull request's and the newer push's lint find nothing yet and run the key too.
  it.live(
    "runs no key twice, nor at once",
    () =>
      Effect.gen(function* () {
        const { clean, killed } = yield* sweeps;
        expect(clean.started.filter((s) => s.endsWith(" lint"))).toHaveLength(1);
        expect(violated(killed, ["twice"])).toEqual([]);
      }),
    120_000,
  );

  // A deploy's result is journaled before the controller answers it, and kept until its step's outcome
  // commits: one that dies in between takes it from the journal instead of deploying again.
  it.live(
    "runs no deploy again whose worker's result arrived",
    () =>
      Effect.gen(function* () {
        const { killed } = yield* sweeps;
        expect(violated(killed, ["redone"])).toEqual([]);
        // Each job's row goes once its step's outcome or its run's end commits.
        expect(killed.map((o) => o.journal)).toEqual(killed.map(() => 0));
      }),
    120_000,
  );

  // settle writes the step's row and its result before it roots their outputs, so a controller that dies
  // in between leaves rows naming outputs the nightly collection may delete.
  it.live(
    "leaves no output a row names without a root",
    () =>
      Effect.gen(function* () {
        expect(violated((yield* sweeps).killed, ["unpinned"])).toEqual([]);
      }),
    120_000,
  );
});

describe("an agent's worker, which outlives the controller", () => {
  /** m1's worker runs while the controller is killed as it marks the step running. */
  const ios = simulate({
    runs: [{ id: "app-2", event: push, steps: [task("ios", { platform: "aarch64-darwin" })] }],
    agents: [m1],
    duration: () => 120,
    reconnect: 30,
    faults: { kill: once(/^\s*update steps set status = 'running'/) },
  }).pipe(Effect.cached, Effect.runSync);

  /**
   * m1's worker deploys under the project's lease while a migration on this host waits for it, and the
   * controller is killed once the migration's step says so (WorkerServer `fleetAcquire`).
   */
  const ship = Effect.suspend(() => {
    let killed = false;

    return simulate({
      runs: [
        {
          id: "app-2",
          event: push,
          steps: [task("ship", { platform: "aarch64-darwin", lease: true, neverReuse: true })],
        },
        {
          id: "app-4",
          event: push,
          steps: [
            task("prep", { neverReuse: true }),
            task("migrate", { needs: ["prep"], lease: true, neverReuse: true }),
          ],
        },
      ],
      agents: [m1],
      tasks: 3,
      duration: (step) => (step === "ship" ? 150 : 20),
      // m1's worker deploys until the migration asked the next controller for the lease, and a while more
      // for that controller to answer; m1 connects again only then, so a controller that keeps m1's
      // worker's lease makes the migration wait.
      until: (step, { asked, granted }) => {
        const ask = asked.find((a) => a.worker === "app-4 migrate" && a.controller === 2);

        return (
          step !== "ship" ||
          (ask !== undefined &&
            (granted.some((g) => g.worker === "app-4 migrate" && g.controller === 2) ||
              Date.now() - ask.at > 100))
        );
      },
      reconnect: ({ asked }) =>
        asked.some(
          (a) => a.worker === "app-4 migrate" && a.controller === 2 && Date.now() - a.at > 150,
        ),
      faults: {
        kill: ({ sql }, { contended }) => {
          if (killed || contended.length === 0 || !sql.startsWith("update steps set waiting = ?"))
            return undefined;
          killed = true;

          return "after";
        },
      },
    });
  }).pipe(Effect.cached, Effect.runSync);

  it.live("dies with the controller in the scenarios below", () =>
    Effect.gen(function* () {
      const [running, waiting] = [yield* ios, yield* ship];
      expect(running.controllers).toBe(2);
      expect(waiting.controllers).toBe(2);
      expect(waiting.contended).toContain("app-4 migrate");
      // m1's worker still held the lease when the migration asked the next controller.
      expect(waiting.asked).toContainEqual(
        expect.objectContaining({ worker: "app-4 migrate", controller: 2, held: true }),
      );
      expect(waiting.killed[0]).toContain("update steps set waiting");
    }),
  );

  it.live("runs on for the next controller, which takes its result", () =>
    Effect.gen(function* () {
      expect((yield* ios).violations).toEqual([]);
    }),
  );

  it.live("keeps its deploy lease from a deploy on another host", () =>
    Effect.gen(function* () {
      expect((yield* ship).violations.filter((v) => v.invariant === "lease")).toEqual([]);
    }),
  );

  /**
   * m1's worker deploys for a push that a newer one supersedes once the deploy runs, which lets the deploy
   * finish, and the controller is killed after `statement`: the run is cancelled, but its driver hadn't
   * finished it.
   */
  const superseded = (statement: RegExp) =>
    simulate({
      runs: [
        {
          id: "app-2",
          event: push,
          steps: [task("ship", { platform: "aarch64-darwin", lease: true, neverReuse: true })],
        },
      ],
      agents: [m1],
      duration: () => 150,
      meanwhile: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql<{
          status: string;
        }>`select status from steps where run_id = 'app-2' and name = 'ship'`.pipe(
          Effect.repeat({
            until: (rows) => rows[0]?.status === "running",
            schedule: Schedule.spaced("5 millis"),
          }),
        );
        yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
      }).pipe(Effect.ignore),
      faults: { kill: once(statement) },
    });

  it.live(
    "runs on for the next controller after its run was superseded, which keeps its result",
    () =>
      Effect.gen(function* () {
        for (const statement of [
          /^\s*update runs set status = 'cancelled'/,
          /^\s*update jobs set result/,
        ]) {
          const outcome = yield* superseded(statement);
          expect(outcome.controllers).toBe(2);
          expect(outcome.violations).toEqual([]);
          expect(outcome.runs.get("app-2")).toBe("cancelled");
          expect(outcome.steps.get("app-2 ship")).toBe("passed");
          expect(outcome.journal).toBe(0);
        }
      }),
  );
});

describe("a deploy's worker that ran on while the controller restarted", () => {
  /**
   * The deploy starts from its setup, and the controller dies as its worker reports its result. The next
   * controller's step for it asks for the setup again, and a newer push supersedes the run meanwhile: that
   * ask holds the database until the supersede waits for it, so the step finds its run cancelled before it
   * reattached the worker.
   */
  it.live("finishes when its run is superseded before its step reattached it", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      let killed = false;
      let wanted = 0;

      const outcome = yield* simulate({
        runs: [
          {
            id: "app-2",
            event: push,
            steps: [
              setup("install"),
              task("deploy", { needs: ["install"], lease: true, neverReuse: true }),
            ],
          },
        ],
        faults: {
          kill: ({ sql }) => {
            if (killed || !/^\s*update jobs set result/.test(sql)) return undefined;
            killed = true;

            return "before";
          },
          slow: (sql) => {
            if (!/^\s*update steps set wanted = 1/.test(sql) || ++wanted < 2) return 0;
            Deferred.doneUnsafe(asked, Effect.void);

            return 30;
          },
        },
        restarted: Deferred.await(asked).pipe(
          Effect.andThen(RunsCore.use((core) => core.supersede("app-2", "superseded by #3"))),
        ),
      });

      expect(outcome.controllers).toBe(2);
      expect(outcome.violations).toEqual([]);
      expect(outcome.runs.get("app-2")).toBe("cancelled");
      expect(outcome.steps.get("app-2 deploy")).toBe("passed");
      expect(outcome.journal).toBe(0);
    }),
  );

  /**
   * m1's worker deploys while the controller restarts, and Gitea fails or never answers the next one's first
   * two asks whether the push's commit is on main.
   */
  it.live("runs on while the next controller can't ask Gitea whether its commit is on main", () =>
    Effect.gen(function* () {
      for (const answer of ["fails", "never"] as const) {
        let asks = 0;

        const outcome = yield* simulate({
          runs: [
            {
              id: "app-2",
              event: push,
              steps: [task("ship", { platform: "aarch64-darwin", lease: true, neverReuse: true })],
            },
          ],
          agents: [m1],
          duration: () => 150,
          reconnect: 30,
          faults: {
            kill: once(/^\s*update steps set status = 'running'/),
            head: (controller) => (controller > 1 && ++asks <= 2 ? answer : undefined),
          },
        });

        expect(outcome.controllers).toBe(2);
        expect(outcome.violations).toEqual([]);
        expect(outcome.runs.get("app-2")).toBe("passed");
        expect(outcome.steps.get("app-2 ship")).toBe("passed");
      }
    }),
  );

  /**
   * m1's worker publishes the bundle it deploys, holding the lease, when systemd stops the controller: the
   * SIGTERM ends the publish's command at once, and the controller answers for 20 ms more, too short for the
   * publish the worker asks it for again. On 8 Dec this failed m1's deploy and ran tower's again.
   */
  it.live("publishes again through the next controller when systemd stops it mid-publish", () =>
    Effect.gen(function* () {
      const bundle = storePath("bundle");

      const outcome = yield* simulate({
        runs: [
          {
            id: "app-2",
            event: push,
            steps: [task("ship", { platform: "aarch64-darwin", lease: true, neverReuse: true })],
          },
        ],
        agents: [m1],
        publishes: (step) => (step === "ship" ? bundle : undefined),
        publishing: 60,
        faults: { stopWhilePublishing: { answering: 20 } },
      });

      expect(outcome.controllers).toBe(2);
      expect(outcome.violations).toEqual([]);
      expect(outcome.steps.get("app-2 ship")).toBe("passed");
      expect(outcome.started).toEqual(["app-2 ship"]);
      expect(outcome.published).toEqual([{ path: bundle, controller: 2 }]);
    }),
  );
});

describe("a rerun of a failed step, which only resets rows", () => {
  /**
   * app-2's lint fails once while its bundle still builds; a rerun runs the lint again, and then the test
   * that needs it.
   */
  const rerun: Scenario = {
    runs: [
      {
        id: "app-2",
        event: push,
        steps: [
          task("lint", { neverReuse: true }),
          task("test", { needs: ["lint"] }),
          task("bundle"),
        ],
      },
    ],
    tasks: 2,
    duration: (step) => (step === "bundle" ? 300 : 20),
    fails: (step, n) => step === "lint" && n === 1,
    // As soon as the lint failed, as `calder rerun` would.
    meanwhile: Workflow.Runs.use((runs) => runs.rerun("app-2")).pipe(
      Effect.retry({ schedule: Schedule.spaced("5 millis") }),
      Effect.ignore,
    ),
  };

  const reruns = Effect.gen(function* () {
    const clean = yield* simulate(rerun);
    expect(clean.runs.get("app-2")).toBe("passed");
    expect(clean.started.filter((s) => s !== "app-2 bundle")).toEqual([
      "app-2 lint",
      "app-2 lint",
      "app-2 test",
    ]);

    const counted = new Map<string, number>();

    const points = clean.statements.flatMap((sql) => {
      const seen = (counted.get(sql) ?? 0) + 1;
      counted.set(sql, seen);

      return boundary.test(sql) ? [{ sql, seen }] : [];
    });

    return yield* Effect.forEach(points, (point) =>
      simulate({
        ...rerun,
        faults: {
          kill: ({ sql, seen }) => (sql === point.sql && seen === point.seen ? "after" : undefined),
        },
      }),
    );
  }).pipe(Effect.cached, Effect.runSync);

  it.live(
    "ends every run, runs nothing twice, and runs the test once the lint passed",
    () =>
      Effect.gen(function* () {
        const killed = yield* reruns;
        expect(violated(killed, ["unended", "lost", "twice", "redone"])).toEqual([]);

        // A controller that died before the rerun's reset leaves the run failed; after it, it passes.
        for (const outcome of killed)
          expect([outcome.runs.get("app-2"), outcome.steps.get("app-2 test")]).toSatisfy(
            ([run, test]: ReadonlyArray<string | undefined>) =>
              (run === "passed" && test === "passed") || (run === "failed" && test === "blocked"),
          );

        expect(killed.some((o) => o.runs.get("app-2") === "passed" && o.controllers === 2)).toBe(
          true,
        );
      }),
    120_000,
  );
});

describe("statements on the SQLite thread, between which other fibers run", () => {
  // `landing`, the result lookup and `flying` are three steps: two runs can both look, find nothing
  // in flight or passed, and both run the key (the spike's background.test.ts failure).
  it.live("run each key once at a time across runs", () =>
    Effect.gen(function* () {
      const outcome = yield* simulate({
        runs: [
          { id: "app-2", event: push, steps: [task("lint")] },
          { id: "app-3", event: pullRequest, steps: [task("lint")] },
          { id: "app-4", event: { ...pullRequest, number: 8 }, steps: [task("lint")] },
        ],
        tasks: 3,
        // A cold read of the results, which every run's lookup of the key makes.
        faults: { slow: (sql) => (/from results join runs/.test(sql) ? 20 : 0) },
      });

      expect(outcome.violations).toEqual([]);
    }),
  );

  /**
   * A run whose cancel comes while `finish` reads its steps: after the step settled, the driver reads the
   * steps to find blocked ones, then `finish` reads the run and the steps.
   */
  const cancelling = Effect.suspend(() => {
    const cancel = Deferred.makeUnsafe<void>();
    let settled = false;
    let reads = 0;
    let cancelled = false;

    return simulate({
      runs: [{ id: "app-2", event: push, steps: [task("lint")] }],
      faults: {
        slow: (sql) => {
          if (/^\s*update steps set\s+status = \?,\s+finished_at/.test(sql)) settled = true;

          if (!settled || !sql.startsWith("select * from steps where run_id = ? order by position"))
            return 0;

          if (++reads !== 2) return 0;
          Deferred.doneUnsafe(cancel, Effect.void);

          return 20;
        },
      },
      meanwhile: Deferred.await(cancel).pipe(
        Effect.andThen(
          Workflow.Runs.use((runs) => runs.cancel("app-2", "cancelled as it finished")),
        ),
        Effect.andThen(Effect.sync(() => (cancelled = true))),
      ),
    }).pipe(Effect.map((outcome) => ({ outcome, reads, cancelled })));
  }).pipe(Effect.cached, Effect.runSync);

  it.live("cancel a run while it finishes in the scenario below", () =>
    Effect.gen(function* () {
      const { outcome, reads, cancelled } = yield* cancelling;
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(cancelled).toBe(true);
      expect(outcome.violations).toEqual([]);
    }),
  );

  // `finish` reads the run, decides its status and writes it in separate statements; a cancel that
  // lands in between is overwritten, and the run passes with the cancel's reason.
  it.live("keep a cancel that lands while the run finishes", () =>
    Effect.gen(function* () {
      const { outcome } = yield* cancelling;
      // The cancel either lands before the run's status is decided, or finds it ended and changes nothing.
      expect([outcome.runs.get("app-2"), outcome.errors.get("app-2")]).toSatisfy(
        ([status, error]: ReadonlyArray<string | null | undefined>) =>
          (status === "cancelled" && error === "cancelled as it finished") ||
          (status === "passed" && error === null),
      );
    }),
  );
});

describe("a Gitea that doesn't answer", () => {
  // Statuses wait in the journal for Gitea (Statuses.ts).
  it.live("holds up no run", () =>
    Effect.gen(function* () {
      const outcome = yield* simulate({
        runs: [
          {
            id: "app-2",
            event: push,
            steps: [task("a"), task("b", { needs: ["a"] }), task("c", { needs: ["b"] })],
          },
        ],
        faults: { gitea: () => "never" },
        patience: 2_000,
      });

      expect(outcome.violations).toEqual([]);
      expect(outcome.runs.get("app-2")).toBe("passed");
    }),
  );
});

describe("a run's progress", () => {
  const reads = (steps: number) =>
    simulate({
      runs: [
        {
          id: "app-2",
          event: push,
          steps: Array.from({ length: steps }, (_, i) =>
            task(`step-${i}`, { needs: i === 0 ? [] : [`step-${i - 1}`] }),
          ),
        },
      ],
      duration: () => 1,
    }).pipe(Effect.map((o) => o.statements.filter((s) => /\brun_plans\b/.test(s)).length));

  // A plan is up to 1.4 MB: a run reads it as it plans and as its evaluation changes it, no more.
  it.live("reads the plan no more often for more steps", () =>
    Effect.gen(function* () {
      expect(yield* reads(8)).toBe(yield* reads(2));
    }),
  );
});

describe("a run that a restart interrupted", () => {
  /** How many statements the next controller reads executions of a project's runs with, `earlier` of them. */
  const reads = (earlier: number) =>
    Effect.gen(function* () {
      let inserted = false;

      const outcome = yield* simulate({
        runs: [
          { id: "app-1000", event: push, steps: [task("lint"), task("test", { needs: ["lint"] })] },
        ],
        meanwhile: Effect.gen(function* () {
          for (let i = 1; i <= earlier; i++) {
            yield* insertRun(`app-${i}`, { at: i });
            yield* insertStep(`app-${i}`, "test", { started: i, finished: i + 1 });
          }

          inserted = true;
        }).pipe(Effect.orDie),
        until: () => inserted,
        // As lint passed, so the next controller starts test.
        faults: { kill: once(/^\s*insert into results/) },
      });

      expect(outcome.controllers).toBe(2);
      expect(outcome.runs.get("app-1000")).toBe("passed");
      const died = Number(outcome.killed[0]!.split(":")[0]);

      return outcome.statements
        .slice(died)
        .filter((sql) =>
          /from (steps|shards)\s+where "run_id" in[^]*status in \('passed', 'failed'\)/i.test(sql),
        ).length;
    });

  // Each of a project's steps waits for its estimates, which on srv-2 came from thousands of runs.
  it.live("goes on without reading more for a project with a longer history", () =>
    Effect.gen(function* () {
      expect(yield* reads(400)).toBe(yield* reads(100));
    }),
  );

  // After the restart the push waits for Gitea. Meanwhile its lint's worker ends, and the pull request comes to
  // its own lint, which has the same key.
  it.live("keeps other runs from its work until its step took the result", () =>
    Effect.gen(function* () {
      const outcome = yield* simulate({
        runs: [
          { id: "app-2", event: push, steps: [task("lint")] },
          {
            id: "app-3",
            event: pullRequest,
            steps: [
              task("types"),
              task("build", { needs: ["types"] }),
              task("lint", { needs: ["build"] }),
            ],
          },
        ],
        tasks: 2,
        duration: (step) => (step === "lint" ? 15 : 5),
        faults: {
          // As build starts, beside the push's lint.
          kill: ({ sql, seen }) =>
            seen === 3 && /^\s*update steps set status = 'running'/.test(sql) ? "after" : undefined,
          head: (controller) => (controller === 2 ? 40 : undefined),
        },
      });

      expect(outcome.controllers).toBe(2);
      expect(outcome.started.toSorted()).toEqual(["app-2 lint", "app-3 build", "app-3 types"]);
      expect(outcome.steps.get("app-3 lint")).toBe("reused");
    }),
  );
});
