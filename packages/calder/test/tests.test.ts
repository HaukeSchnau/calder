import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Tests from "#/controller/Tests.ts";
import type { JobEvent, PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const record = (
  name: string,
  status: Tests.TestRecord["status"],
  file = "a.test.ts",
): Tests.TestRecord => ({ suite: "", name, file, status });

describe("Tests", () => {
  it("counts a test that ran again once, with its last outcome", () => {
    const records = [
      record("passes on retry", "failed"),
      record("fails twice", "failed"),
      record("steady", "passed"),
      record("steady", "passed", "b.test.ts"),
      record("passes on retry", "passed"),
      record("fails twice", "timeout"),
    ];

    expect(Tests.count(records)).toEqual({ passed: 3, failed: 1, skipped: 0, flaky: 1 });
    expect(Tests.outcomes(records).map((t) => t.superseded)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("a step's test records", () => {
  const task: PlannedStep = {
    ...step,
    name: "test",
    kind: "task",
    needs: [],
    neverReuse: true,
    detail: "test",
    task: {
      shell: null,
      keyBase: "test",
      inputs: [],
      interpolates: [],
      shards: null,
      each: null,
      deps: "deps",
      outputs: [],
      secrets: [],
      platform: null,
    },
  };

  const result = (name: string, status: Tests.TestRecord["status"]) => ({
    suite: "s",
    name,
    file: "a.test.ts",
    status,
    durationMs: 1,
    message: null,
  });

  it.live(
    "keep failures and skips, and passes only of tests that failed here or in an earlier run",
    () =>
      Effect.gen(function* () {
        const { steps, read } = yield* drive({
          steps: [task],
          // `flaky` failed in app-1 and `other` failed in another project's run.
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`insert into tests (run_id, project, step, suite, name, file, status, duration_ms, message, created_at)
              values ('app-1', 'app', 'test', 's', 'flaky', 'a.test.ts', 'failed', 1, 'no', 1),
                ('other-1', 'other', 'test', 's', 'other', 'a.test.ts', 'failed', 1, 'no', 1)`;
          }),
          work: (_, emit) =>
            emit({
              _tag: "Tests",
              results: [
                result("steady", "passed"),
                result("flaky", "passed"),
                result("other", "passed"),
                result("retried", "failed"),
                result("retried", "passed"),
                result("todo", "skipped"),
              ],
            } satisfies JobEvent),
          read: SqlClient.SqlClient.pipe(
            Effect.flatMap(
              (sql) =>
                sql<{
                  name: string;
                  status: string;
                  superseded: number;
                }>`select name, status, superseded from tests where run_id = 'app-2' order by rowid`,
            ),
          ),
        });

        expect(read).toEqual([
          { name: "flaky", status: "passed", superseded: 0 },
          { name: "retried", status: "failed", superseded: 1 },
          { name: "retried", status: "passed", superseded: 0 },
          { name: "todo", status: "skipped", superseded: 0 },
        ]);
        expect(steps.get("test")?.tests).toEqual({ passed: 4, failed: 0, skipped: 1, flaky: 1 });
      }),
  );

  /** The run of a browser task over `files`, whose browser crashed after the first; `retried` is its second job's. */
  const crashed = (files: ReadonlyArray<string>, retried: Tests.TestRecord["status"]) => {
    let job = 0;

    return drive({
      steps: [
        {
          ...task,
          task: {
            ...task.task!,
            each: files.map((file) => ({ file, key: file, always: false })),
          },
        },
      ],
      work: (_, emit) => {
        const again = job++ > 0;

        return emit({
          _tag: "Tests",
          results: files.flatMap((file, i) => {
            const passed = { ...result(file, "passed"), file };
            const status = i === 0 ? "passed" : again ? retried : "unfinished";

            // Every file passed in the other browser, whose tests have the same names.
            return status === "passed"
              ? [passed]
              : [passed, { ...result(status === "failed" ? "saves" : "(file)", status), file }];
          }),
        } satisfies JobEvent);
      },
      result: () =>
        job > 1 && retried === "passed"
          ? undefined
          : {
              _tag: "Failed",
              error: null,
              tag: "TaskFailed",
              message: job > 1 ? "the second job's" : "the first job's",
              key: null,
            },
      read: SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) =>
          Effect.all({
            files: sql<{ file: string; status: string }>`select file, status from file_results
              where run_id = 'app-2' order by file`,
            tests: sql`select name from tests where run_id = 'app-2'`,
          }),
        ),
      ),
    });
  };

  const many = Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(97 + i)}.test.ts`);

  it.live("count files the run ended before neither as failing tests nor as files that ran", () =>
    Effect.gen(function* () {
      const { steps, read, status } = yield* crashed(many, "unfinished");
      expect(status).toBe("failed");
      expect(steps.get("test")).toMatchObject({
        status: "failed",
        tests: { passed: 12, failed: 0, skipped: 0, flaky: 0 },
        files: { total: 12, ran: 1, flaky: 0 },
      });
      // Nothing reuses them, and no test's history has a failure of theirs.
      expect(read).toEqual({ files: [{ file: "a.test.ts", status: "passed" }], tests: [] });
    }),
  );

  it.live("say what failed when a file the run ended before runs again and fails", () =>
    Effect.gen(function* () {
      const { steps, read } = yield* crashed(many.slice(0, 2), "failed");
      expect(steps.get("test")).toMatchObject({
        status: "failed",
        error: { message: "the second job's" },
        tests: { failed: 1 },
        files: { total: 2, ran: 2, flaky: 0 },
      });
      expect(read).toMatchObject({
        files: [
          { file: "a.test.ts", status: "passed" },
          { file: "b.test.ts", status: "failed" },
        ],
      });
    }),
  );

  it.live("run a few files the run ended before again, and pass when those pass", () =>
    Effect.gen(function* () {
      const { steps, read } = yield* crashed(many.slice(0, 3), "passed");
      expect(steps.get("test")).toMatchObject({
        status: "passed",
        files: { total: 3, ran: 3, flaky: 0 },
      });
      expect(read).toMatchObject({
        files: many.slice(0, 3).map((file) => ({ file, status: "passed" })),
      });
    }),
  );
});
