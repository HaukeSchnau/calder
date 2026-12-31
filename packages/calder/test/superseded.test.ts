import { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Rows from "#/controller/Rows.ts";
import type { Cache } from "#/controller/Cache.ts";
import type { Gate } from "#/controller/Gate.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { taskKey } from "#/Keys.ts";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const attr = "nixosConfigurations.srv-1.config.system.build.toplevel";
const old = "/nix/store/d7gk87np000000000000000000000000-nixos-system-srv-1.drv";
const next = "/nix/store/37i5xxmr000000000000000000000000-nixos-system-srv-1.drv";

const build = (drv: string | null, name = "srv-1"): PlannedStep => ({
  ...step,
  name,
  kind: "build",
  needs: [],
  detail: attr,
  build: { attr, drv, out: drv?.replace(/\.drv$/, "") ?? null, system: null },
});

/** A run of `id` (`<project>-<number>`) with its build steps, each pending unless it says otherwise. */
const insert = (
  id: string,
  options: {
    readonly status: Domain.RunStatus;
    readonly event?: Domain.Event;
    readonly sha?: string;
    readonly at?: number;
    readonly reuse?: "all" | "none";
    readonly builds?: ReadonlyArray<readonly [PlannedStep, Domain.StepStatus?]>;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = id.slice(0, id.lastIndexOf("-"));
    const number = Number(id.slice(id.lastIndexOf("-") + 1));
    const event = options.event ?? { _tag: "Push", branch: "main" };
    const builds = options.builds ?? [];

    const plan = {
      version: 1,
      app: null,
      trust: "trusted",
      reuse: "all",
      schedules: [],
      steps: builds.map(([s]) => s),
    };

    yield* sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status, created_at,
        trace_id, span_id, reuse)
      values (${id}, ${project}, ${number}, ${JSON.stringify(event)}, ${options.sha ?? id}, 'main', 'title', 'hauke', 1, 'trusted',
        ${options.status}, ${options.at ?? number}, 't', 's', ${options.reuse ?? "all"})`;

    if (options.status !== "queued" && options.status !== "planning")
      yield* sql`insert into run_plans (run_id, plan) values (${id}, ${JSON.stringify(plan)})`;

    for (const [position, [s, status]] of builds.entries()) {
      yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
        values (${id}, ${s.name}, ${s.kind}, ${status ?? "pending"}, ${JSON.stringify(s)}, ${position}, 's')`;
    }
  }).pipe(Effect.orDie);

const task = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  neverReuse: true,
  detail: name,
  task: {
    shell: null,
    keyBase: name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
    offload: true,
    preview: false,
    lease: false,
  },
});

const until = <A>(effect: Effect.Effect<A, never, SqlClient.SqlClient>, done: (a: A) => boolean) =>
  effect.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }));

const statusOf = (run: string, name: string) =>
  Effect.map(Rows.loadStep(run, name), (row) => row?.status ?? "pending");

describe("a superseded run's running build", () => {
  it.live(
    "knows what the runs that go on build, and whether a run of the project may still add builds",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const live = Rows.liveBuilds("infra");
        // infra-587 builds the old closure; superseded, it is cancelled.
        yield* insert("infra-587", { status: "cancelled", builds: [[build(old), "running"]] });
        expect(yield* live).toEqual({ unknown: false, drvs: [] });

        // The run that replaced it hasn't planned yet, or has to evaluate srv-1 first.
        yield* insert("infra-590", { status: "planning" });
        expect((yield* live).unknown).toBe(true);
        yield* sql`delete from runs where id = 'infra-590'`;
        yield* insert("infra-590", { status: "running", builds: [[build(null)]] });
        expect((yield* live).unknown).toBe(true);
        yield* sql`update steps set spec = ${JSON.stringify(build(next))} where run_id = 'infra-590'`;
        expect(yield* live).toEqual({ unknown: false, drvs: [next] });

        // Another project's unsettled builds count; its runs that haven't planned or evaluated don't.
        yield* insert("other-3", {
          status: "running",
          builds: [[build(old, "host")], [build("/nix/store/x-done.drv", "done"), "reused"]],
        });
        yield* insert("other-4", { status: "planning" });
        yield* insert("other-5", { status: "running", builds: [[build(null, "host")]] });
        expect(yield* live).toEqual({ unknown: false, drvs: [next, old] });
      }).pipe(Effect.provide(sqlite)),
  );
});

describe("a superseded run's deploy", () => {
  it.live(
    "stops only once a run that goes on builds another key, and none may take its result",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = (name: string): PlannedStep => ({ ...task(name), neverReuse: false });
        yield* insert("app-2", { status: "running", builds: [[store("testflight"), "running"]] });
        const app2 = (yield* Rows.loadRun("app-2"))!;
        const stops = Rows.builtInstead(app2, "testflight", "k1");

        const key = (run: string, k: string | null) =>
          sql`update steps set key = ${k} where run_id = ${run}`.pipe(Effect.orDie);

        // Runs that plan, have no such step, or don't know its key yet replace nothing.
        yield* insert("other-3", { status: "running", builds: [[store("testflight")]] });
        yield* key("other-3", "k2");
        yield* insert("app-3", { status: "planning" });
        yield* insert("app-4", { status: "running", builds: [[store("lint")]] });
        yield* insert("app-5", { status: "running", builds: [[store("testflight")]] });
        // Nor does a pull request's run, which never replaces a push's.
        yield* insert("app-8", { status: "running", builds: [[store("testflight")]] });
        yield* sql`update runs set branch = 'feature', pr = 8 where id = 'app-8'`;
        yield* key("app-8", "k2");
        expect(yield* stops).toBe(false);

        // One with another key does, while its step goes on.
        yield* key("app-5", "k2");
        expect(yield* stops).toBe(true);
        yield* sql`update steps set status = 'cancelled' where run_id = 'app-5'`;
        expect(yield* stops).toBe(false);
        yield* sql`update steps set status = 'pending' where run_id = 'app-5'`;

        // Unless a run that may take its result has its key, also in a step of another name.
        yield* key("app-4", "k1");
        expect(yield* stops).toBe(false);
        yield* insert("app-6", {
          status: "running",
          reuse: "none",
          builds: [[store("testflight")]],
        });
        yield* insert("app-7", { status: "running", builds: [[task("testflight")]] });
        yield* sql`update steps set key = 'k1' where run_id in ('app-6', 'app-7')`;
        yield* key("app-4", null);
        expect(yield* stops).toBe(true);
      }).pipe(Effect.provide(sqlite)),
  );
});

describe("a superseded run's running job", () => {
  type Last = Effect.Effect<void, never, SqlClient.SqlClient>;

  type Hook = Effect.Effect<Last | void, never, RunsCore | SqlClient.SqlClient>;

  /**
   * Drives run 2, whose `first` step's job runs for 2 s, and supersedes it once that runs: `before` runs
   * first, `after` right after, and what either returns once run 2's step ended. Returns how long that
   * step took to end after it was superseded.
   */
  const superseded = (
    first: PlannedStep,
    options: {
      readonly before?: Hook;
      readonly after?: Hook;
      readonly cache?: Cache["Service"];
      readonly onDone?: () => void;
      /** Steps of run 2 besides `first`, which wait for its slot. */
      readonly extra?: ReadonlyArray<PlannedStep>;
      /** What `first`'s worker does with its job's point of no return as it starts, before the supersede. */
      readonly worker?: (gate: Gate) => void;
    } = {},
  ) =>
    Effect.gen(function* () {
      let stoppedAfter = Number.POSITIVE_INFINITY;
      const started = yield* Deferred.make<Gate>();

      const driven = yield* drive({
        steps: [first, ...(options.extra ?? [])],
        ...(options.cache === undefined ? {} : { cache: options.cache }),
        work: (name, _, gate) =>
          name === first.name
            ? Effect.gen(function* () {
                options.worker?.(gate!);
                yield* Deferred.succeed(started, gate!);
                yield* Effect.sleep("2 seconds");
                options.onDone?.();
              })
            : Effect.void,
        meanwhile: Effect.gen(function* () {
          yield* until(statusOf("app-2", first.name), (s) => s === "running");
          yield* Deferred.await(started);

          for (const e of options.extra ?? []) {
            yield* until(
              Effect.map(Rows.loadStep("app-2", e.name), (row) => row?.waiting ?? null),
              (w) => w !== null,
            );
          }

          const last1 = yield* options.before ?? Effect.void;
          const at = Date.now();
          yield* (yield* RunsCore).supersede("app-2", "superseded by #3");
          const last2 = yield* options.after ?? Effect.void;
          yield* until(statusOf("app-2", first.name), Rows.terminal);
          stoppedAfter = Date.now() - at;

          for (const last of [last1, last2]) if (last !== undefined) yield* last;
        }),
      });

      return { ...driven, stoppedAfter, gate: yield* Deferred.await(started) };
    });

  const later = (run: string, name: string) =>
    until(statusOf(run, name), Rows.terminal).pipe(Effect.asVoid);

  /** Starts `run`'s step `name` beside the run, and waits until it waits for `reason`. */
  const waits = (run: string, name: string, reason: (waiting: string | null) => boolean) =>
    Effect.gen(function* () {
      yield* (yield* RunsCore).step(run, name).pipe(Effect.forkChild);
      yield* until(
        Effect.map(Rows.loadStep(run, name), (row) => row?.waiting ?? null),
        reason,
      );

      return later(run, name);
    });

  it.live("stops a build once the run that replaced it builds another derivation", () =>
    Effect.gen(function* () {
      const { status, steps, stoppedAfter } = yield* superseded(build(old), {
        before: insert("app-3", {
          status: "running",
          sha: "newer",
          at: 3,
          builds: [[build(next)]],
        }),
      });

      expect(status).toBe("cancelled");
      expect(steps.get("srv-1")?.status).toBe("cancelled");
      expect(stoppedAfter).toBeLessThan(1000);
    }),
  );

  it.live(
    "stops a build at once while the run that replaced it still plans, when another claim waits for its slots",
    () =>
      Effect.gen(function* () {
        const { steps, jobs, stoppedAfter } = yield* superseded(build(old), {
          before: Effect.gen(function* () {
            yield* insert("app-4", {
              status: "running",
              sha: "other",
              at: 4,
              builds: [[build(next, "other")]],
            });

            const last = yield* waits(
              "app-4",
              "other",
              (w) => w?.startsWith("a build slot") === true,
            );

            yield* insert("app-3", { status: "planning", sha: "newer", at: 3 });

            return last;
          }),
        });

        expect(steps.get("srv-1")?.status).toBe("cancelled");
        expect(stoppedAfter).toBeLessThan(1000);
        expect(jobs).toEqual(["srv-1", "other"]);
      }),
  );

  it.live(
    "runs a build on while the run that replaced it plans, and that run's build of the same derivation waits for it without a slot and takes its output",
    () =>
      Effect.gen(function* () {
        let built = false;

        const cache = {
          has: () => Effect.sync(() => built),
          keep: () => Effect.void,
          publish: () => Effect.void,
          pin: unused,
        };

        const { steps, jobs } = yield* superseded(build(old), {
          // Workflow.create supersedes older runs as soon as it created the run, before that one planned.
          before: insert("app-3", { status: "planning", sha: "newer", at: 3 }),
          after: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`delete from runs where id = 'app-3'`.pipe(Effect.orDie);
            yield* insert("app-3", {
              status: "running",
              sha: "newer",
              at: 3,
              builds: [[build(old, "srv-1-again")]],
            });

            const last = yield* waits(
              "app-3",
              "srv-1-again",
              (w) => w === "another run's build of the same derivation",
            );

            return Effect.gen(function* () {
              yield* last;
              expect(yield* statusOf("app-3", "srv-1-again")).toBe("reused");
            });
          }),
          cache,
          onDone: () => void (built = true),
        });

        expect(steps.get("srv-1")?.status).toBe("passed");
        expect(jobs).toEqual(["srv-1"]);
      }),
  );

  it.live(
    "waits only for a build of the same derivation that started, not one still queued for a slot",
    () =>
      Effect.gen(function* () {
        const { steps, jobs } = yield* drive({
          steps: [build(next, "busy")],
          work: (name) => (name === "busy" ? Effect.sleep("1 second") : Effect.void),
          meanwhile: Effect.gen(function* () {
            yield* until(statusOf("app-2", "busy"), (s) => s === "running");
            const core = yield* RunsCore;
            // Run 3's build of srv-1 queues for the only build slot; run 4's, on a deploy's critical path, takes the lane.
            yield* insert("app-3", {
              status: "running",
              sha: "three",
              at: 3,
              builds: [[build(old)]],
            });
            yield* core.step("app-3", "srv-1").pipe(Effect.forkChild);
            yield* until(
              Effect.map(Rows.loadStep("app-3", "srv-1"), (row) => row?.waiting ?? null),
              (w) => w?.startsWith("a build slot") === true,
            );
            yield* insert("app-4", {
              status: "running",
              sha: "four",
              at: 4,
              builds: [[{ ...build(old), critical: true }]],
            });
            yield* core.step("app-4", "srv-1").pipe(Effect.forkChild);
            yield* until(statusOf("app-4", "srv-1"), Rows.terminal);
            expect(yield* statusOf("app-2", "busy")).toBe("running");
            yield* later("app-3", "srv-1");
          }),
        });

        expect(steps.get("busy")?.status).toBe("passed");
        expect(jobs.slice(0, 2)).toEqual(["busy", "srv-1"]);
      }),
  );

  it.live(
    "withdraws its queued builds first, so they neither start nor count as waiting for the running build's slot",
    () =>
      Effect.gen(function* () {
        // The infra-891 shape: m1 builds, mbp waits for the same pool, and the run that replaced it plans.
        const { steps, jobs } = yield* superseded(build(old), {
          before: insert("app-3", { status: "planning", sha: "newer", at: 3 }),
          extra: [build(next, "srv-2")],
        });

        expect(steps.get("srv-1")?.status).toBe("passed");
        expect(steps.get("srv-2")?.status).toBe("cancelled");
        expect(jobs).toEqual(["srv-1"]);
      }),
  );

  it.live("never starts a queued task once the run is superseded", () =>
    Effect.gen(function* () {
      const { steps, jobs } = yield* superseded(task("lint"), { extra: [task("check")] });
      expect(steps.get("lint")?.status).toBe("cancelled");
      expect(steps.get("check")?.status).toBe("cancelled");
      expect(jobs).toEqual(["lint"]);
    }),
  );

  it.live("stops a task at once and gives its slot to the run that replaced it", () =>
    Effect.gen(function* () {
      let tookOver = Number.POSITIVE_INFINITY;

      const { steps, jobs, stoppedAfter } = yield* superseded(task("lint"), {
        before: Effect.gen(function* () {
          yield* insert("app-3", {
            status: "running",
            sha: "newer",
            at: 3,
            builds: [[task("check")]],
          });
          // Run 3's task waits for the only task slot, which run 2's lint holds.
          const at = Date.now();
          const last = yield* waits("app-3", "check", (w) => w?.startsWith("a task slot") === true);

          return last.pipe(Effect.tap(() => Effect.sync(() => void (tookOver = Date.now() - at))));
        }),
      });

      expect(steps.get("lint")?.status).toBe("cancelled");
      expect(stoppedAfter).toBeLessThan(1000);
      expect(jobs).toEqual(["lint", "check"]);
      expect(tookOver).toBeLessThan(1500);
    }),
  );

  it.live("lets a deploy finish", () =>
    Effect.gen(function* () {
      const { steps } = yield* superseded(
        { ...task("deploy-srv-1"), task: { ...task("deploy-srv-1").task!, lease: true } },
        {
          before: insert("app-3", { status: "running", sha: "newer", at: 3 }),
        },
      );

      expect(steps.get("deploy-srv-1")?.status).toBe("passed");
    }),
  );

  /** A store build, which may stop until it starts its upload. */
  const storeBuild: PlannedStep = {
    ...task("testflight"),
    neverReuse: false,
    task: { ...task("testflight").task!, lease: "testflight" },
  };

  it.live("stops a deploy before its point of no return, which it then may not pass", () =>
    Effect.gen(function* () {
      const { steps, stoppedAfter, gate } = yield* superseded(storeBuild, {
        worker: (gate) => gate.stoppable(),
        before: newer("passed", "another"),
      });

      expect(steps.get("testflight")?.status).toBe("cancelled");
      expect(stoppedAfter).toBeLessThan(1000);
      // Its worker asks only now, such as one whose agent was away: it must not upload.
      expect(gate.pass()).toBe(false);
    }),
  );

  /**
   * Run 3, which replaced run 2, with its store build of `keyBase`, or of run 2's key, started beside the
   * run. Returns once that build knows its key, and what checks that it ends `ends`.
   */
  const newer = (ends: Domain.StepStatus, keyBase = "testflight") =>
    Effect.gen(function* () {
      yield* insert("app-3", {
        status: "running",
        sha: "newer",
        at: 3,
        builds: [[{ ...storeBuild, task: { ...storeBuild.task!, keyBase } }]],
      });
      yield* (yield* RunsCore).step("app-3", "testflight").pipe(Effect.forkChild);
      yield* until(
        Effect.map(Rows.loadStep("app-3", "testflight"), (row) => row?.key ?? null),
        (key) => key !== null,
      );

      return Effect.gen(function* () {
        yield* later("app-3", "testflight");
        expect(yield* statusOf("app-3", "testflight")).toBe(ends);
      });
    });

  it.live(
    "stops a deploy before its point of no return once the newer run builds another key, which then takes its lease",
    () =>
      Effect.gen(function* () {
        const { steps, stoppedAfter, jobs } = yield* superseded(storeBuild, {
          worker: (gate) => gate.stoppable(),
          before: newer("passed", "another"),
        });

        expect(steps.get("testflight")?.status).toBe("cancelled");
        expect(stoppedAfter).toBeLessThan(1000);
        expect(jobs).toEqual(["testflight", "testflight"]);
      }),
  );

  it.live(
    "lets a deploy finish while the newer run builds the same key, which takes its result",
    () =>
      Effect.gen(function* () {
        const { steps, jobs } = yield* superseded(storeBuild, {
          worker: (gate) => gate.stoppable(),
          before: newer("reused"),
        });

        expect(steps.get("testflight")?.status).toBe("passed");
        expect(jobs).toEqual(["testflight"]);
      }),
  );

  it.live(
    "takes only the result of the run that deployed last, so a revert to an app built before uploads it again",
    () =>
      Effect.gen(function* () {
        for (const reverted of [false, true]) {
          const { steps, jobs } = yield* drive({
            steps: [storeBuild],
            // app-1 built this key; with `reverted`, a run between them deployed another.
            passed: ["testflight"],
            number: 3,
            resume: reverted
              ? Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`update lease_steps set run = 2 where project = 'app#testflight'`;
                })
              : Effect.void,
          });

          expect(steps.get("testflight")?.status).toBe(reverted ? "passed" : "reused");
          expect(jobs).toEqual(reverted ? ["testflight"] : []);
        }
      }),
  );

  /**
   * The stack has A (app-1's result). app-2 deploys B and ends as `b` says, `cancelled` once its command
   * runs. Then app-3 goes back to A: returns how B ended, how A ended, and the jobs that ran.
   */
  const backToA = (b: "passed" | "failed" | "died" | "cancelled" | "never started") =>
    Effect.gen(function* () {
      const stack = (keyBase: string): PlannedStep => ({
        ...task("deploy-gitea"),
        neverReuse: false,
        task: { ...task("deploy-gitea").task!, keyBase, lease: true },
      });

      let ended: Domain.StepStatus | undefined;
      let back: Domain.StepStatus | undefined;

      const { jobs } = yield* drive({
        steps: [stack("B")],
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status, provenance)
            values (${taskKey("A", {}, null)}, 'app-1', 'deploy-gitea', 'trusted', 'null', '{}', 1, 'passed', 'default-branch')`;
          yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy-gitea', 1)`;
        }),
        work: (_, __, ___, job) =>
          b === "cancelled" && job.run.id === "app-2" ? Effect.sleep("5 seconds") : Effect.void,
        placed: (_, job) => b !== "never started" || job.run.id !== "app-2",
        result: (_, job) =>
          job.run.id !== "app-2" || b === "passed" || b === "cancelled"
            ? undefined
            : b === "failed"
              ? { _tag: "Failed", tag: "Exit", message: "exited with 1", error: null, key: null }
              : { _tag: "Died", message: "it never came back" },
        meanwhile: Effect.gen(function* () {
          if (b === "cancelled") {
            const sql = yield* SqlClient.SqlClient;
            yield* until(
              sql<{ run: number }>`select run from lease_steps where project = 'app'`.pipe(
                Effect.orDie,
              ),
              ([lease]) => lease?.run === 2,
            );
            yield* (yield* RunsCore).cancel("app-2", "cancelled by hauke");
          }

          ended = yield* until(statusOf("app-2", "deploy-gitea"), Rows.terminal);
          yield* insert("app-3", { status: "running", sha: "a", at: 3, builds: [[stack("A")]] });
          back = yield* (yield* RunsCore).step("app-3", "deploy-gitea");
        }),
      });

      return { ended, back, jobs };
    });

  it.live.each(["passed", "failed", "died", "cancelled"] as const)(
    "deploys A again after a deploy of B that %s, whatever B changed before it ended",
    (b) =>
      Effect.gen(function* () {
        expect(yield* backToA(b)).toEqual({
          ended: b,
          back: "passed",
          jobs: ["deploy-gitea", "deploy-gitea"],
        });
      }),
  );

  it.live("takes A's result after a deploy of B that ended before it held the lease", () =>
    Effect.gen(function* () {
      expect(yield* backToA("never started")).toEqual({
        ended: "died",
        back: "reused",
        jobs: ["deploy-gitea"],
      });
    }),
  );

  it.live(
    "takes a preview's result only from its own pull request, whose lease the deploy held",
    () =>
      Effect.gen(function* () {
        const preview: PlannedStep = {
          ...task("preview"),
          neverReuse: false,
          task: { ...task("preview").task!, preview: true, lease: true },
        };

        for (const [holder, ends] of [
          ["app#pr-7", "reused"],
          ["app#pr-8", "passed"],
        ] as const) {
          const { steps } = yield* drive({
            event: { _tag: "PullRequest", number: 7, base: "main", head: "feature", fork: false },
            steps: [preview],
            passed: ["preview"],
            resume: Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`update lease_steps set project = ${holder} where step = 'preview'`;
            }),
          });

          expect(steps.get("preview")?.status).toBe(ends);
        }
      }),
  );

  it.live("lets a deploy finish while the newer run plans, or ends before it knows its key", () =>
    Effect.gen(function* () {
      for (const before of [
        insert("app-3", { status: "planning", sha: "newer", at: 3 }),
        // Such as a push of the same app whose checks failed, so it never reaches the store build.
        insert("app-3", {
          status: "failed",
          sha: "newer",
          at: 3,
          builds: [[storeBuild, "skipped"]],
        }),
      ]) {
        const { steps } = yield* superseded(storeBuild, {
          worker: (gate) => gate.stoppable(),
          before,
        });

        expect(steps.get("testflight")?.status).toBe("passed");
      }
    }),
  );

  it.live(
    "doesn't take an earlier result while a build of another key runs, which it replaces",
    () =>
      Effect.gen(function* () {
        // The store has A (app-1's result), app-2 builds B, and app-3 reverts to A.
        const b = { ...storeBuild, task: { ...storeBuild.task!, keyBase: "B" } };

        const { steps } = yield* superseded(b, {
          worker: (gate) => gate.stoppable(),
          before: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status, provenance)
            values (${taskKey("testflight", {}, null)}, 'app-1', 'testflight', 'trusted', 'null', '{}', 1, 'passed',
              'default-branch')`.pipe(Effect.orDie);
            // B hasn't taken the lease yet, so app-1 is still the last run that deployed.
            yield* sql`update lease_steps set run = 1 where project = 'app#testflight'`.pipe(
              Effect.orDie,
            );

            return yield* newer("passed");
          }),
        });

        expect(steps.get("testflight")?.status).toBe("cancelled");
      }),
  );

  it.live("stops a deploy whose worker says it may stop only after the supersede", () =>
    Effect.gen(function* () {
      let gate: Gate | undefined;

      const { steps } = yield* superseded(storeBuild, {
        worker: (started) => void (gate ??= started),
        before: newer("passed", "another"),
        after: Effect.sync(() => gate!.stoppable()),
      });

      expect(steps.get("testflight")?.status).toBe("cancelled");
    }),
  );

  it.live("lets a deploy finish once it passed its point of no return", () =>
    Effect.gen(function* () {
      const { steps } = yield* superseded(storeBuild, {
        worker: (gate) => {
          gate.stoppable();
          expect(gate.pass()).toBe(true);
        },
      });

      expect(steps.get("testflight")?.status).toBe("passed");
    }),
  );

  // Its worker is older than the gate, and may upload without asking.
  it.live("lets a deploy finish whose worker didn't say it may stop", () =>
    Effect.gen(function* () {
      const { steps } = yield* superseded(storeBuild);
      expect(steps.get("testflight")?.status).toBe("passed");
    }),
  );
});

describe("a cancelled run's running job", () => {
  it.live("stops at once", () =>
    Effect.gen(function* () {
      let stoppedAfter = Number.POSITIVE_INFINITY;

      const { status, steps } = yield* drive({
        steps: [task("lint")],
        work: () => Effect.sleep("2 seconds"),
        meanwhile: Effect.gen(function* () {
          yield* until(statusOf("app-2", "lint"), (s) => s === "running");
          const at = Date.now();
          yield* (yield* RunsCore).cancel("app-2", "cancelled by hauke");
          yield* until(statusOf("app-2", "lint"), Rows.terminal);
          stoppedAfter = Date.now() - at;
        }),
      });

      expect(status).toBe("cancelled");
      expect(steps.get("lint")?.status).toBe("cancelled");
      expect(stoppedAfter).toBeLessThan(1000);
    }),
  );

  it.live("never lets a queued job of the run start on the slot it frees", () =>
    Effect.gen(function* () {
      const { steps, jobs } = yield* drive({
        steps: [task("lint"), task("check")],
        work: () => Effect.sleep("2 seconds"),
        meanwhile: Effect.gen(function* () {
          yield* until(statusOf("app-2", "lint"), (s) => s === "running");
          yield* until(
            Effect.map(Rows.loadStep("app-2", "check"), (row) => row?.waiting ?? null),
            (w) => w !== null,
          );
          yield* (yield* RunsCore).cancel("app-2", "cancelled by hauke");
          yield* until(statusOf("app-2", "check"), Rows.terminal);
        }),
      });

      expect(steps.get("check")?.status).toBe("cancelled");
      expect(jobs).toEqual(["lint"]);
    }),
  );
});

describe("a new run", () => {
  it.live(
    "replaces active pushes and schedules of older revisions of its branch, when it is a push",
    () =>
      Effect.gen(function* () {
        const hourly: Domain.Event = { _tag: "Schedule", cron: "23 * * * *" };
        yield* insert("infra-587", { status: "running", sha: "a" });
        yield* insert("infra-588", { status: "running", sha: "b" });
        yield* insert("infra-589", { status: "running", sha: "b", event: hourly });
        yield* insert("infra-586", {
          status: "running",
          sha: "a",
          event: { _tag: "Manual", branch: "main", inputs: {} } as Domain.Event,
        });
        yield* insert("infra-585", { status: "passed", sha: "z" });
        yield* insert("infra-590", { status: "queued", sha: "c" });
        const push = { project: "infra", number: 592, branch: "main", pr: null, sha: "c" };
        expect(
          [
            ...(yield* Rows.replaced({ ...push, event: { _tag: "Push", branch: "main" } })),
          ].toSorted(),
        ).toEqual(["infra-587", "infra-588", "infra-589"]);
        // A schedule of the head replaces nothing, and isn't replaced by a push of the same revision.
        yield* insert("infra-591", { status: "running", sha: "c", event: hourly });
        expect(yield* Rows.replaced({ ...push, event: hourly })).toEqual([]);
        expect(
          yield* Rows.replaced({ ...push, event: { _tag: "Push", branch: "main" } }),
        ).not.toContain("infra-591");
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("replaces every older release check of its project, whatever each checks", () =>
    Effect.gen(function* () {
      const event: Domain.Event = { _tag: "Check", ref: Domain.releaseRef, base: "main" };
      yield* insert("infra-601", { status: "running", sha: "a", event });
      yield* insert("infra-602", { status: "running", sha: "b", event });
      yield* insert("infra-603", { status: "queued", sha: "a", event });
      const third = { project: "infra", number: 603, event, branch: "main", pr: null, sha: "a" };
      expect(yield* Rows.replaced(third)).toEqual(["infra-601", "infra-602"]);
    }).pipe(Effect.provide(sqlite)),
  );
});
