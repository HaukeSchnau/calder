// Runs whose workers ran on while the controller restarted (Jobs `adopted`), as the next controller drives them.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import { notStarted } from "#/controller/Jobs.ts";
import { compatibility, type JobResult, type PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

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
};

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
});
