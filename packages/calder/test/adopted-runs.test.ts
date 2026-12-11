// Runs whose workers ran on while the controller restarted (Jobs `adopted`), as the next controller drives them.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import { notStarted } from "#/controller/Jobs.ts";
import * as Rows from "#/controller/Rows.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { taskKey } from "#/Keys.ts";
import { compatibility, type JobResult, type PlannedStep, stopsUntil } from "#/Protocol.ts";
import { drive, sha, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const passed: JobResult = { _tag: "Passed", value: null, outputs: {}, key: null };

const task = (name: string, platform: string | null = null): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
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
    platform,
  },
});

const install: PlannedStep = {
  ...step,
  name: "install",
  kind: "setup",
  needs: [],
  target: false,
  detail: "pnpm install",
  setup: { deps: "deps", platform: null },
};

/** A deploy on m1 that holds the project's lease, after `needs`. */
const leased = (needs: ReadonlyArray<string> = [], shards: number | null = null): PlannedStep => {
  const deploy = task("deploy", "aarch64-darwin");

  return {
    ...deploy,
    needs: [...needs],
    neverReuse: true,
    task: { ...deploy.task!, lease: true, shards },
  };
};

const m1: AgentUsage = {
  name: "m1",
  platform: "aarch64-darwin",
  slots: 1,
  running: 1,
  connected: true,
  graced: false,
  build: "b",
  compatibility,
  current: true,
  evaluator: false,
  evaluates: false,
  portableOnly: false,
  pools: ["trusted", "default-branch"],
  deploys: null,
  memory: null,
  each: null,
  room: null,
  host: "m1",
  free: 0,
  builds: 0,
  freeBuilds: 0,
  live: false,
  first: false,
  stale: false,
};

/** `app-2` was cancelled before the restart, with its step `running` still running. */
const cancelled = (running: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`update runs set status = 'cancelled', error = 'superseded by #3' where id = 'app-2'`;
    yield* sql`update steps set status = 'running', started_at = 2 where run_id = 'app-2' and name = ${running}`;
  });

/** Waits until `app-2`'s driver finished it: a run cancelled before the restart is `cancelled` already. */
const finished = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ finished_at: number | null }>`select finished_at from runs where id = 'app-2'`,
).pipe(
  Effect.repeat({
    until: (rows) => rows[0]?.finished_at !== null,
    schedule: Schedule.spaced("10 millis"),
  }),
  Effect.timeout("5 seconds"),
  Effect.orDie,
  Effect.asVoid,
);

describe("a run whose workers ran on while the controller restarted", () => {
  it.live("goes on with an agent's worker, which holds no slot of this host's", () =>
    Effect.gen(function* () {
      // The adopted worker's reserve holds until the worker settles, which here it never does. Its worker
      // runs until lint started in this host's only task slot.
      const linted = yield* Deferred.make<void>();

      const { status, jobs } = yield* drive({
        steps: [task("ios", "aarch64-darwin"), task("lint")],
        agents: () => [m1],
        adoptedSteps: [{ step: "ios", agent: "m1" }],
        work: (name) =>
          name === "ios"
            ? Deferred.await(linted)
            : name === "lint"
              ? Deferred.succeed(linted, undefined)
              : Effect.void,
        result: (name) => (name === "ios" ? passed : undefined),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["ios (adopted on m1)", "lint"]);
    }),
  );

  it.live(
    "of a pull request goes on with an agent's worker before any agent of its platform connected",
    () =>
      Effect.gen(function* () {
        const { status, jobs } = yield* drive({
          steps: [task("ios", "aarch64-darwin")],
          event: { _tag: "PullRequest", number: 7, head: "feature", base: "main", fork: false },
          adoptedSteps: [{ step: "ios", agent: "m1" }],
          result: () => passed,
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["ios (adopted on m1)"]);
      }),
  );

  it.live("checks the files of a task with `each` its adopted worker doesn't", () =>
    Effect.gen(function* () {
      const checked: Array<ReadonlyArray<string> | null> = [];
      const base = task("test");

      const { status } = yield* drive({
        steps: [
          {
            ...base,
            task: {
              ...base.task!,
              shards: 2,
              each: ["a", "b", "c"].map((file) => ({ file, key: `key-${file}`, always: false })),
            },
          },
        ],
        // The split of the restart's controller gave shard 1 only `c`; this one's would give it `a` and `c`.
        adoptedSteps: [{ step: "test", shard: { index: 1, count: 2 }, files: ["c"] }],
        result: (_step, job) => {
          checked.push(job.files);

          return passed;
        },
      });

      expect(status).toBe("passed");
      expect(checked.toSorted()).toEqual([["a", "b"], ["c"]]);
    }),
  );

  it.live("leaves the job that ran a task's failed files again to its retry", () =>
    Effect.gen(function* () {
      const base = task("test");

      const { status, jobs } = yield* drive({
        steps: [
          {
            ...base,
            task: {
              ...base.task!,
              shards: 2,
              each: ["a", "b"].map((file) => ({ file, key: `key-${file}`, always: false })),
            },
          },
        ],
        adoptedSteps: [{ step: "test", shard: { index: 3, count: 2 }, files: ["b"] }],
        result: () => passed,
      });

      expect(status).toBe("passed");
      expect(jobs).toContain("test (abandoned)");
    }),
  );

  it.live("lets a new job of a deploy replace what an earlier one reported", () =>
    Effect.gen(function* () {
      const deploy = task("deploy");
      let journaled: ReadonlyArray<unknown> | undefined;

      // What a job before reported, such as one an agent lost after its worker said it died.
      const { status } = yield* drive({
        steps: [{ ...deploy, neverReuse: true, task: { ...deploy.task!, lease: true } }],
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`insert into jobs (id, token_hash, pool, spec, created_at, result, keeps)
            values ('earlier', 'hash', 'trusted', ${JSON.stringify({ _tag: "Step", run: { id: "app-2" }, step: "deploy", shard: null })},
              1, '{"_tag":"Died","message":"it died"}', 1)`,
        ),
        // As the new job starts.
        before: () =>
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql`select id from jobs`).pipe(
            Effect.map((rows) => void (journaled = rows)),
          ),
      });

      expect(status).toBe("passed");
      expect(journaled).toEqual([]);
    }),
  );

  it.live("finishes an action with the worker it started", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive({
        steps: [
          {
            ...step,
            name: "migrate",
            kind: "action",
            needs: [],
            neverReuse: true,
            detail: "migrate",
            action: { deploy: true, secrets: [] },
          },
        ],
        adoptedSteps: [{ step: "migrate" }],
        result: () => passed,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["migrate (adopted)"]);
    }),
  );

  it.live("runs an action anew whose worker asked for it only after the restart", () =>
    Effect.gen(function* () {
      let reattached = false;

      const { status, jobs } = yield* drive({
        steps: [
          {
            ...step,
            name: "migrate",
            kind: "action",
            needs: [],
            neverReuse: true,
            detail: "migrate",
            action: { deploy: true, secrets: [] },
          },
        ],
        adoptedSteps: [{ step: "migrate" }],
        result: () => (reattached ? passed : ((reattached = true), notStarted)),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["migrate (adopted)", "migrate"]);
    }),
  );

  it.live("plans anew when the plan job's worker asked for it only after the restart", () =>
    Effect.gen(function* () {
      let reattached = false;

      const { status, jobs } = yield* drive({
        steps: [task("lint")],
        unplanned: true,
        adoptedPlan: true,
        plans: () =>
          Effect.sync(() => (reattached ? undefined : ((reattached = true), notStarted))),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["plan (adopted)", "plan", "lint"]);
    }),
  );

  it.live(
    "plans anew when the plan job's worker had another earlier plan than this controller would hand it",
    () =>
      Effect.gen(function* () {
        const { status, jobs } = yield* drive({
          steps: [task("lint")],
          unplanned: true,
          adoptedPlan: { earlier: { revision: "a".repeat(40), derivations: {} } },
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["plan (abandoned)", "plan", "lint"]);
      }),
  );

  it.live(
    "plans anew when the plan job's worker ran in another pool than the run's now, as before its branch became the default",
    () =>
      Effect.gen(function* () {
        const { status, jobs } = yield* drive({
          steps: [task("lint")],
          unplanned: true,
          adoptedPlan: { pool: "trusted" },
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["plan (abandoned)", "plan", "lint"]);
      }),
  );

  it.live("takes its plan from the plan job's worker", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive({
        steps: [task("lint")],
        unplanned: true,
        adoptedPlan: true,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["plan (adopted)", "lint"]);
    }),
  );

  // Superseded while it deployed, which a deploy finishes: the run's driver hadn't finished it.
  it.live("takes the result of a cancelled run's deploy from the worker that deploys", () =>
    Effect.gen(function* () {
      const deploy = task("deploy", "aarch64-darwin");

      const { status, jobs, steps } = yield* drive({
        steps: [{ ...deploy, neverReuse: true, task: { ...deploy.task!, lease: true } }],
        agents: () => [m1],
        adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true }],
        resume: cancelled("deploy"),
        result: () => passed,
        meanwhile: finished,
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["deploy (adopted on m1)"]);
      expect(steps.get("deploy")?.status).toBe("passed");
    }),
  );

  it.live("stops a cancelled run's other workers and its plan job at once", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [task("lint")],
        adoptedSteps: [{ step: "lint" }],
        adoptedPlan: true,
        resume: cancelled("lint"),
        meanwhile: finished,
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["plan (abandoned)", "lint (abandoned)"]);
      expect(steps.get("lint")?.status).toBe("cancelled");
    }),
  );

  it.live("takes the result of a deploy whose run a newer push superseded since the restart", () =>
    Effect.gen(function* () {
      const deploy = task("deploy", "aarch64-darwin");
      const superseded = yield* Deferred.make<void>();

      const { status, jobs, steps } = yield* drive({
        steps: [
          task("lint"),
          { ...deploy, needs: ["lint"], neverReuse: true, task: { ...deploy.task!, lease: true } },
        ],
        agents: () => [m1],
        adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true }],
        // The deploy's step reattaches its worker only once lint ended, after the supersede.
        work: (name) => (name === "lint" ? Deferred.await(superseded) : Effect.void),
        result: () => passed,
        meanwhile: Effect.gen(function* () {
          yield* Rows.loadStep("app-2", "lint").pipe(
            Effect.repeat({
              until: (row) => row?.status === "running",
              schedule: Schedule.spaced("5 millis"),
            }),
          );
          yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
          yield* Deferred.succeed(superseded, undefined);
          yield* finished;
        }).pipe(Effect.orDie),
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["lint", "deploy (adopted on m1)"]);
      expect(steps.get("deploy")?.status).toBe("passed");
    }),
  );

  // Whether it printed its point of no return before the restart is unknown, so it finishes.
  it.live("lets an adopted store build finish when its run is superseded after the restart", () =>
    Effect.gen(function* () {
      const deploy = task("testflight", "aarch64-darwin");
      const announced = yield* Deferred.make<void>();

      const { steps } = yield* drive({
        steps: [
          {
            ...deploy,
            neverReuse: true,
            task: { ...deploy.task!, lease: "testflight", pointOfNoReturn: "uploading" },
          },
        ],
        agents: () => [m1],
        adoptedSteps: [{ step: "testflight", agent: "m1", keeps: true }],
        // It sends again what it said before the restart.
        work: (_, emit) =>
          emit({
            _tag: "Log",
            stream: "calder",
            text: stopsUntil("uploading"),
            timestamp: Date.now(),
          }).pipe(
            Effect.andThen(Deferred.succeed(announced, undefined)),
            Effect.andThen(Effect.sleep("1 second")),
          ),
        result: () => passed,
        meanwhile: Effect.gen(function* () {
          yield* Rows.loadStep("app-2", "testflight").pipe(
            Effect.repeat({
              until: (row) => row?.status === "running",
              schedule: Schedule.spaced("5 millis"),
            }),
          );
          yield* Deferred.await(announced);
          yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
          yield* finished;
        }).pipe(Effect.orDie),
      });

      expect(steps.get("testflight")?.status).toBe("passed");
    }),
  );

  // A new job runs it because the adopted worker never started it, so it is no further than that job.
  it.live(
    "stops a store build that runs anew after the restart until it printed its point of no return",
    () =>
      Effect.gen(function* () {
        const deploy = task("testflight", "aarch64-darwin");
        let starts = 0;

        const { steps, jobs } = yield* drive({
          steps: [
            {
              ...deploy,
              neverReuse: true,
              task: { ...deploy.task!, lease: "testflight", pointOfNoReturn: "uploading" },
            },
          ],
          agents: () => [m1],
          adoptedSteps: [{ step: "testflight", agent: "m1" }],
          work: (_, emit) =>
            Effect.gen(function* () {
              starts += 1;

              if (starts > 1) {
                yield* emit({
                  _tag: "Log",
                  stream: "calder",
                  text: stopsUntil("uploading"),
                  timestamp: Date.now(),
                });
              }

              yield* Effect.sleep("1 second");
            }),
          result: () => (starts > 1 ? passed : notStarted),
          meanwhile: Effect.gen(function* () {
            yield* Effect.sync(() => starts).pipe(
              Effect.repeat({ until: (n) => n > 1, schedule: Schedule.spaced("5 millis") }),
            );
            yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
            yield* finished;
          }).pipe(Effect.orDie),
        });

        expect(jobs).toEqual(["testflight (adopted on m1)", "testflight"]);
        expect(steps.get("testflight")?.status).toBe("cancelled");
      }),
  );

  it.live("withdraws an adopted deploy superseded before its worker said it never started it", () =>
    Effect.gen(function* () {
      const deploy = task("testflight", "aarch64-darwin");
      const superseded = yield* Deferred.make<void>();

      const { steps, jobs } = yield* drive({
        steps: [{ ...deploy, neverReuse: true, task: { ...deploy.task!, lease: "testflight" } }],
        agents: () => [m1],
        adoptedSteps: [{ step: "testflight", agent: "m1" }],
        work: () => Deferred.await(superseded),
        result: () => notStarted,
        meanwhile: Effect.gen(function* () {
          yield* Rows.loadStep("app-2", "testflight").pipe(
            Effect.repeat({
              until: (row) => row?.status === "running",
              schedule: Schedule.spaced("5 millis"),
            }),
          );
          yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
          yield* Deferred.succeed(superseded, undefined);
          yield* finished;
        }).pipe(Effect.orDie),
      });

      expect(jobs).toEqual(["testflight (adopted on m1)"]);
      expect(steps.get("testflight")?.status).toBe("cancelled");
    }),
  );

  // The deploy's step reattaches its worker only once its setup ended, after the supersede.
  it.live(
    "takes the result of a deploy whose run a newer push superseded while its setup ran",
    () =>
      Effect.gen(function* () {
        const superseded = yield* Deferred.make<void>();

        const { status, jobs, steps } = yield* drive({
          steps: [install, leased(["install"])],
          agents: () => [m1],
          adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true }],
          work: (name) => (name === "install" ? Deferred.await(superseded) : Effect.void),
          result: () => passed,
          meanwhile: Effect.gen(function* () {
            yield* Rows.loadStep("app-2", "install").pipe(
              Effect.repeat({
                until: (row) => row?.status === "running",
                schedule: Schedule.spaced("5 millis"),
              }),
            );
            yield* RunsCore.use((core) => core.supersede("app-2", "superseded by #3"));
            yield* Deferred.succeed(superseded, undefined);
            yield* finished;
          }).pipe(Effect.orDie),
        });

        expect(status).toBe("cancelled");
        expect(jobs).toEqual(["install", "deploy (adopted on m1)"]);
        expect(steps.get("deploy")?.status).toBe("passed");
      }),
  );

  // A run superseded while it ran keeps each shard's outcome and result too.
  it.live("leaves a cancelled run's sharded deploy to cancel, though a shard's worker passed", () =>
    Effect.gen(function* () {
      const { jobs, steps, read } = yield* drive({
        steps: [leased([], 2)],
        agents: () => [m1],
        adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true, shard: { index: 1, count: 2 } }],
        resume: cancelled("deploy"),
        result: () => passed,
        meanwhile: finished,
        read: Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.all({
            shards: sql`select shard, key, status from shards where run_id = 'app-2'`,
            results: sql`select key, step, provenance from results where run_id = 'app-2'`,
          }),
        ),
      });

      const key = taskKey("deploy", {}, { index: 1, count: 2 });
      expect(jobs).toEqual(["deploy (adopted on m1)"]);
      expect(steps.get("deploy")?.status).toBe("cancelled");
      expect(read).toEqual({
        shards: [{ shard: 1, key, status: "passed" }],
        results: [{ key, step: "deploy", provenance: "default-branch" }],
      });
    }),
  );

  it.live("stops the deploy of a run Calder no longer trusts", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [leased()],
        event: { _tag: "Push", branch: "renovate/effect" },
        untrustedBranches: ["renovate/**"],
        agents: () => [m1],
        adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true }],
        result: () => passed,
        meanwhile: finished,
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual(["deploy (abandoned)"]);
      expect(steps.get("deploy")?.status).toBe("cancelled");
    }),
  );
});

describe("the restart's check that a run's commit is on the default branch", () => {
  // The run waits until Gitea answers its third ask, and its qa runs only then.
  it.live("takes the result of the run's deploy while Gitea can't say", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [leased(), task("qa")],
        defaultBranch: { head: sha, unanswered: 2 },
        agents: () => [m1],
        adoptedSteps: [{ step: "deploy", agent: "m1", keeps: true }],
        result: () => passed,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["deploy (adopted on m1)", "qa"]);
      expect(steps.get("deploy")?.status).toBe("passed");
    }),
  );

  // Such as one of a branch that became the default since it started.
  it.live("starts nothing until Gitea answers, and cancels the run on a no", () =>
    Effect.gen(function* () {
      const head = "a".repeat(40);

      const { status, jobs, read } = yield* drive({
        steps: [task("qa")],
        defaultBranch: { head, unanswered: 1 },
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select error from runs where id = 'app-2'`,
        ),
      });

      expect(status).toBe("cancelled");
      expect(jobs).toEqual([]);
      expect(read).toEqual([
        {
          error: `push to main of app names ${sha.slice(0, 12)}, which isn't on main at Gitea (its head is ${head.slice(0, 12)})`,
        },
      ]);
    }),
  );

  it.live("drives a run though another run's check failed", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive({
        steps: [task("qa")],
        // app-0's event doesn't parse.
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (
            sql,
          ) => sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status,
            created_at, trace_id, span_id) values ('app-0', 'app', 0, '{', ${sha}, 'title', 'hauke', 1, 'trusted', 'running', 0, 't', 's')`,
        ),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["qa"]);
    }),
  );
});
