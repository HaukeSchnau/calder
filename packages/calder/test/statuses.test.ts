import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import { Gitea } from "#/controller/Gitea.ts";
import { RunsCore } from "#/controller/Runs.ts";
import * as Statuses from "#/controller/Statuses.ts";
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

describe("the run's status", () => {
  it.live("fails with a step that failed while a slower step still runs", () =>
    Effect.gen(function* () {
      const red = yield* Deferred.make<void>();

      const { status, history, statuses } = yield* drive({
        steps: [task("fast"), action("slow")],
        result: (name) => (name === "fast" ? failed : undefined),
        work: (name) => (name === "slow" ? Deferred.await(red) : Effect.void),
        statusDelay: (context, state) => {
          if (context === "calder" && state === "failure") Deferred.doneUnsafe(red, Effect.void);

          return undefined;
        },
      });

      expect(status).toBe("failed");
      expect(history.indexOf("calder: failure: failed: fast; 1 steps left")).toBeGreaterThan(
        history.indexOf("calder/fast: failure: exited with 1"),
      );
      expect(history.indexOf("calder: failure: failed: fast; 1 steps left")).toBeLessThan(
        history.findIndex((h) => h.startsWith("calder/slow: success")),
      );
      expect(statuses.get("calder")).toBe("failure: failed: fast");
    }),
  );

  it.live("names an output that went missing while a slower step still runs", () =>
    Effect.gen(function* () {
      const red = yield* Deferred.make<void>();
      const files = task("test-files");

      const { history } = yield* drive({
        steps: [
          {
            ...files,
            task: {
              ...files.task!,
              each: [{ file: "a.test.ts", key: "a", always: false }],
              outputs: ["report"],
            },
          },
          {
            ...step,
            name: "test-files.report",
            kind: "output",
            needs: ["test-files"],
            detail: "report",
            output: { task: "test-files", output: "report" },
          },
          action("slow"),
        ],
        work: (name) => (name === "slow" ? Deferred.await(red) : Effect.void),
        statusDelay: (context, state) => {
          if (context === "calder" && state === "failure") Deferred.doneUnsafe(red, Effect.void);

          return undefined;
        },
      });

      expect(history).toContain("calder: failure: failed: test-files.report; 1 steps left");
    }),
  );

  it.live("doesn't fail early once a newer run superseded the run", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const superseded = yield* Deferred.make<void>();

      const { history, steps } = yield* drive({
        steps: [
          action("outlivesSupersede"),
          { ...task("stillPending"), after: ["outlivesSupersede"] },
        ],
        result: (name) => (name === "outlivesSupersede" ? failed : undefined),
        work: (name) =>
          name === "outlivesSupersede"
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(superseded)))
            : Effect.void,
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(started);
          const core = yield* RunsCore;
          yield* core.supersede("app-2", "a newer run");
          yield* Deferred.succeed(superseded, undefined);
        }),
      });

      expect(steps.get("outlivesSupersede")?.status).toBe("failed");
      expect(
        history.filter((h) => h.startsWith("calder: failure") && h.includes("steps left")),
      ).toEqual([]);
    }),
  );
});
