import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Gitea } from "#/controller/Gitea.ts";
import { RunsCore } from "#/controller/Runs.ts";
import * as Statuses from "#/controller/Statuses.ts";
import * as Workflow from "#/controller/Workflow.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

describe("the status outbox", () => {
  it.live(
    "sends a context Gitea couldn't take again after its backoff, without holding up the others",
    () =>
      Effect.gen(function* () {
        const sent: Array<{ readonly at: number; readonly status: string }> = [];
        let refused = false;

        const gitea = Layer.succeed(Gitea)({
          status: (_repo, _sha, status) =>
            Effect.suspend(() => {
              const at = Date.now();

              // Gitea doesn't answer the first status of calder/a.
              if (status.context === "calder/a" && !refused) {
                refused = true;
                sent.push({ at, status: "unanswered" });

                return Effect.fail(
                  new Error("no answer") as unknown as HttpClientError.HttpClientError,
                );
              }

              sent.push({ at, status: `${status.context} ${status.state}` });

              return Effect.void;
            }),
          requiredChecks: unused,
          head: unused,
          pullTitle: unused,
          comment: unused,
          dispatch: unused,
          repos: unused,
          hasFile: unused,
          fullName: unused,
          pull: unused,
          mergedPull: unused,
          mergePull: unused,
          openPulls: unused,
          closedPulls: unused,
        });

        const began = Date.now();

        yield* Effect.gen(function* () {
          const statuses = yield* Statuses.Statuses;

          const post = (context: string, state: "pending" | "success") =>
            statuses.post("schnau/app", "5".repeat(40), {
              context,
              state,
              description: state,
              targetUrl: "http://calder.test",
            });

          yield* post("calder/a", "pending");
          yield* post("calder/a", "success");
          yield* post("calder/b", "success");
          yield* statuses.drained;
        }).pipe(
          Effect.provide(Statuses.layer.pipe(Layer.provide(gitea))),
          Effect.timeout("5 seconds"),
        );

        const statuses = sent.map((s) => s.status);
        // b went at once; a's two statuses went in order once a's backoff passed, and nothing else was tried.
        expect(statuses).toEqual([
          "unanswered",
          "calder/b success",
          "calder/a pending",
          "calder/a success",
        ]);
        expect(sent[1]!.at - began).toBeLessThan(500);
        expect(sent[2]!.at - sent[0]!.at).toBeGreaterThanOrEqual(900);
      }).pipe(Effect.provide(sqlite)),
    10_000,
  );
});

const task = (name: string): PlannedStep => ({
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
    platform: null,
  },
});

/** An action, which takes an action slot, so it runs beside the tests' one task slot. */
const action = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "action",
  needs: [],
  detail: name,
  action: { deploy: false, secrets: [] },
});

const failed: JobResult = {
  _tag: "Failed",
  tag: "TaskFailed",
  message: "exited with 1",
  error: null,
  key: null,
};

const runStatus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ status: string }>`select status from runs where id = 'app-2'`;

  return row?.status;
}).pipe(Effect.orDie);

const until = (done: (status: string | undefined) => boolean) =>
  runStatus.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("5 seconds"),
    Effect.orDie,
  );

/** Completes once Gitea is asked to take a failed `calder` status. */
const watchRed = Effect.gen(function* () {
  const red = yield* Deferred.make<void>();

  const statusDelay = (context: string, state: string) => {
    if (context === "calder" && state === "failure") Deferred.doneUnsafe(red, Effect.void);

    return undefined;
  };

  return { red, statusDelay };
});

describe("the run's status", () => {
  it.live("fails with a step that failed while a slower step still runs", () =>
    Effect.gen(function* () {
      const { red, statusDelay } = yield* watchRed;
      let sawRed = false;

      const { status, history, statuses } = yield* drive({
        steps: [task("fast"), action("slow")],
        result: (name) => (name === "fast" ? failed : undefined),
        work: (name) =>
          name === "slow"
            ? Deferred.await(red).pipe(
                Effect.andThen(Effect.sync(() => (sawRed = true))),
                Effect.timeout("3 seconds"),
                Effect.ignore,
              )
            : Effect.void,
        statusDelay,
      });

      expect(sawRed).toBe(true);
      expect(status).toBe("failed");
      expect(history.indexOf("calder: failure: failed: fast; 1 steps left")).toBeLessThan(
        history.findIndex((h) => h.startsWith("calder/slow: success")),
      );
      expect(history.indexOf("calder: failure: failed: fast; 1 steps left")).toBeGreaterThan(
        history.indexOf("calder/fast: failure: exited with 1"),
      );
      expect(statuses.get("calder")).toBe("failure: failed: fast");
    }),
  );

  it.live("turns green again once a rerun of the failed step passes", () =>
    Effect.gen(function* () {
      let calls = 0;
      const again = yield* Deferred.make<void>();

      const { status, history, statuses } = yield* drive({
        steps: [task("fast"), action("slow")],
        result: (name) => (name === "fast" && calls++ === 0 ? failed : undefined),
        work: (name) => (name === "slow" ? Deferred.await(again) : Effect.void),
        meanwhile: Effect.gen(function* () {
          yield* until((s) => s === "running");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql<{ status: string }>`select status from steps
              where run_id = 'app-2' and name = 'fast'`.pipe(
              Effect.repeat({
                until: (rows) => rows[0]?.status === "failed",
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.orDie,
            );
          });
          const runs = yield* Workflow.Runs;
          yield* runs.rerun("app-2").pipe(Effect.orDie);
          yield* Deferred.succeed(again, undefined);
          yield* until((s) => s === "passed");
        }),
      });

      expect(status).toBe("passed");
      expect(history).toContain("calder: failure: failed: fast; 1 steps left");
      expect(history.indexOf("calder: pending: running again: fast")).toBeGreaterThan(
        history.indexOf("calder: failure: failed: fast; 1 steps left"),
      );
      expect(statuses.get("calder")).toMatch(/^success: passed in/);
    }),
  );

  it.live("doesn't fail with a skipped step", () =>
    Effect.gen(function* () {
      const { status, history, statuses } = yield* drive({
        steps: [task("fast"), action("slow")],
        result: (name) =>
          name === "fast" ? { _tag: "Skipped", reason: "mbp is offline" } : undefined,
        work: (name) => (name === "slow" ? Effect.sleep("200 millis") : Effect.void),
      });

      expect(status).toBe("passed");
      expect(history.filter((h) => h.startsWith("calder: failure"))).toEqual([]);
      expect(statuses.get("calder")).toMatch(/^success/);
    }),
  );

  it.live("doesn't fail early once a newer run superseded the run", () =>
    Effect.gen(function* () {
      const superseded = yield* Deferred.make<void>();

      const { history, steps } = yield* drive({
        // An action runs on after its run was superseded; `next` hasn't ended when it fails.
        steps: [action("act"), { ...task("next"), after: ["act"] }],
        result: (name) => (name === "act" ? failed : undefined),
        work: (name) => (name === "act" ? Deferred.await(superseded) : Effect.void),
        meanwhile: Effect.gen(function* () {
          yield* until((s) => s === "running");
          const core = yield* RunsCore;
          yield* core.supersede("app-2", "a newer run");
          yield* Deferred.succeed(superseded, undefined);
        }),
      });

      expect(steps.get("act")?.status).toBe("failed");
      expect(
        history.filter((h) => h.startsWith("calder: failure") && h.includes("steps left")),
      ).toEqual([]);
    }),
  );
});
