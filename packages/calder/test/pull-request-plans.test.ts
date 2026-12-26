import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { RunsCore } from "#/controller/Runs.ts";
import * as Waits from "#/controller/Waits.ts";
import { appAttr, type PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";
import { insertRun } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const check: PlannedStep = {
  ...step,
  name: "check",
  kind: "action",
  needs: [],
  detail: "check",
  action: { deploy: false, secrets: [], preview: false },
};

const drv = {
  drv: "/nix/store/dddddddddddddddddddddddddddddddd-a.drv",
  out: "/nix/store/dddddddddddddddddddddddddddddddd-a",
  system: "x86_64-linux",
};

const pullRequest = (fork: boolean) =>
  ({ _tag: "PullRequest", number: 5, base: "main", head: "feature", fork }) as const;

/** Footprint records 1 of a trusted run and 2 of a pull request's. */
const records = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`insert into evaluations (id, project, attr, footprint, count, digest, trust, run_id, created_at, provenance)
    values (1, 'app', 'a', 1, 1, 'd', 'trusted', 'app-0', 1, 'default-branch'), (2, 'app', 'b', 1, 1, 'd', 'pr', 'app-0', 1, 'pr')`;
});

describe("a pull request's plan", () => {
  it.live("keeps a passing result for the merge queue when every rule was filtered out", () =>
    Effect.gen(function* () {
      const run = (event: Domain.Event) =>
        drive({ steps: [], event, unplanned: true, plan: { filtered: true } });

      const { status, statuses } = yield* run(pullRequest(false));
      expect(status).toBe("passed");
      expect([...statuses.keys()]).toEqual(["calder"]);
      expect(statuses.get("calder")).toMatch(/^success:/);

      const train = yield* run({ _tag: "Check", ref: "calder/check/train-main", base: "main" });
      expect(train.status).toBe("passed");
      expect([...train.statuses.keys()]).toEqual([]);
    }),
  );

  it.live("of a fork runs in the forks' pool", () =>
    Effect.gen(function* () {
      const { pools } = yield* drive({ steps: [check], event: pullRequest(true), unplanned: true });
      expect(pools.get("plan")).toBe("fork");
      expect(pools.get("check")).toBe("fork");
    }),
  );

  it.live(
    "of a same-repo pull request says which attributes a trusted run may take, which the worker can't claim",
    () =>
      Effect.gen(function* () {
        const plan = (fromRecords: Record<string, number>, event = pullRequest(false)) =>
          Effect.map(
            drive({
              steps: [check],
              event,
              unplanned: true,
              seed: records,
              plan: { derivations: { a: drv, b: drv }, fromRecords, trusted: ["a", "b", appAttr] },
            }),
            (driven) => driven.plan.trusted,
          );

        expect(yield* plan({ a: 1 })).toEqual(["a", "b", appAttr]);
        // An attribute it took from a pull request's record isn't one, the others are.
        expect(yield* plan({ a: 1, b: 2 })).toEqual(["a", appAttr]);
        // Nor the app's name, when the record that named it is a pull request's.
        expect(yield* plan({ a: 1, [appAttr]: 2 })).toEqual(["a", "b"]);
        expect(yield* plan({ a: 1 }, pullRequest(true))).toBeUndefined();
      }),
  );

  it.live(
    "that a merge reused gives the merge the records it took, so the audit lists the merge with the pull request",
    () =>
      Effect.gen(function* () {
        const seed = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const plan = {
            version: 1,
            app: "app",
            trust: "pr",
            reuse: "all",
            schedules: [],
            steps: [],
            derivations: { a: drv, b: drv },
            trusted: ["a", "b", appAttr],
          };

          yield* sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status, created_at,
            trace_id, span_id, fork, tree)
          values ('app-0', 'app', 0, ${JSON.stringify(pullRequest(false))}, 'pr-head', 'feature', 't', 'h', 0, 'pr', 'passed', 0, 't', 's', 0, 'tree-1')`;
          yield* sql`insert into run_plans (run_id, plan, provenance) values ('app-0', ${JSON.stringify(plan)}, 'pr')`;
          yield* sql`insert into run_records (run_id, attr, evaluation) values ('app-0', 'a', 1), ('app-0', 'b', 2)`;
        });

        const { planJob, read } = yield* drive({
          steps: [check],
          unplanned: true,
          seed,
          resume: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`update runs set tree = 'tree-1' where id = 'app-2'`,
          ),
          // The merge's plan took a and the app's name from the pull request's and evaluated b itself.
          plan: {
            derivations: { a: drv, b: drv },
            reused: { revision: "pr-head", attrs: ["a", appAttr] },
          },
          read: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`select attr, evaluation from run_records where run_id = 'app-2' order by attr`,
          ),
        });

        expect(planJob?.earlier?.revision).toBe("pr-head");
        expect(read).toEqual([{ attr: "a", evaluation: 1 }]);
      }),
  );
});

describe("the plan of a pull request the merge queue brought up to date", () => {
  it.live("goes before an older pull request's, since every other merge waits for its run", () =>
    Effect.gen(function* () {
      const waits = Waits.make();
      const started = yield* Deferred.make<void>();
      const queued = yield* Deferred.make<void>();
      const order: Array<string> = [];

      yield* drive({
        steps: [],
        unplanned: true,
        // The push's plan holds the one slot until both pull requests' wait for it.
        plans: (job) =>
          Effect.sync(() => order.push(job.run.id)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(queued)),
            Effect.as(undefined),
          ),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(started);
          const sql = yield* SqlClient.SqlClient;
          const runs = yield* RunsCore;

          for (const number of [3, 4]) {
            const id = `app-${number}`;
            yield* insertRun(id, {
              at: number,
              status: "queued",
              trust: "pr",
              event: JSON.stringify({ ...pullRequest(false), number, head: `f${number}` }),
            });
            yield* sql`delete from run_plans where run_id = ${id}`;
            yield* sql`update runs set finished_at = null where id = ${id}`;
          }

          yield* sql`insert into merges (project, pr, base, status, requested_at)
            values ('app', 4, 'main', 'updating', 1)`;

          const both = yield* Effect.forkChild(
            Effect.all([runs.plan("app-3"), runs.plan("app-4")], { concurrency: "unbounded" }),
          );

          yield* Effect.sync(() => waits.look().lengths).pipe(
            Effect.repeat({
              until: (all) => all.some((p) => p.attributes.pool === "plans" && p.value === 2),
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          // Its background lookup may not have read the merge queue yet.
          yield* runs.findHeads;
          yield* Deferred.succeed(queued, undefined);
          yield* Fiber.join(both);
        }).pipe(Effect.orDie),
      }).pipe(Effect.provideService(Waits.Waits, waits));

      expect(order).toEqual(["app-2", "app-4", "app-3"]);
    }),
  );
});

describe("a trusted run's plan", () => {
  it.live("runs in the run's pool as its job gets a slot, which the plan carries", () =>
    Effect.gen(function* () {
      const { pools, read } = yield* drive({
        steps: [check],
        unplanned: true,
        // main stops being the default branch while the plan job waits.
        defaultBranchLater: "trunk",
        // No longer the default branch's, the push plans because a push rule names main.
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql`insert into pipeline_pushes (project, tree, branches) values ('app', 'tree', '["main"]')`,
        ),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select provenance from run_plans where run_id = 'app-2'`,
        ),
      });

      expect(pools.get("plan")).toBe("trusted");
      expect(read).toEqual([{ provenance: "trusted" }]);
    }),
  );
});
