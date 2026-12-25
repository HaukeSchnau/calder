import { Calder, Report } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Tests from "#/controller/Tests.ts";
import type { JobEvent, PlannedStep } from "#/Protocol.ts";
import { lastWords } from "#/worker/Steps.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const record = (
  name: string,
  status: Tests.TestRecord["status"],
  report: number,
  file = "a.test.ts",
): Tests.TestRecord => ({ suite: "", name, file, status, report });

describe("Tests", () => {
  it("counts a test that ran again once, with its last outcome", () => {
    const records = [
      record("passes on retry", "failed", 1),
      record("fails twice", "failed", 1),
      record("steady", "passed", 1),
      record("steady", "passed", 1, "b.test.ts"),
      record("passes on retry", "passed", 2),
      record("fails twice", "timeout", 2),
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

describe("results of one name", () => {
  const said = (records: ReadonlyArray<Tests.TestRecord>) =>
    Tests.outcomes(records).map((t) =>
      t.superseded ? "superseded" : t.flaky ? "flaky" : t.status,
    );

  it("are different tests in one report, and a later report replaces all of them", () => {
    const first = [record("a", "passed", 1), record("a", "failed", 1)];
    expect(said(first)).toEqual(["passed", "failed"]);
    expect(said([...first, record("a", "passed", 2), record("a", "passed", 2)])).toEqual([
      "superseded",
      "superseded",
      "flaky",
      "passed",
    ]);
    // Two tests of one title failed, and the second report has only one.
    expect(said([...first, record("a", "passed", 2)])).toEqual([
      "superseded",
      "superseded",
      "flaky",
    ]);
  });

  it("stand for a whole file until a later report has the file", () => {
    const file = record("(file)", "unfinished", 1);
    expect(said([file, record("a", "passed", 1)])).toEqual(["unfinished", "passed"]);
    expect(said([file, record("a", "passed", 2, "b.test.ts")])).toEqual(["unfinished", "passed"]);
    expect(said([file, record("a", "passed", 2)])).toEqual(["superseded", "passed"]);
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
            Effect.forEach(
              [
                [
                  result("steady", "passed"),
                  result("flaky", "passed"),
                  result("other", "passed"),
                  result("retried", "failed"),
                ],
                [result("retried", "passed"), result("todo", "skipped")],
              ],
              (results) => emit({ _tag: "Tests", results } satisfies JobEvent),
              { discard: true },
            ),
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

  /** What Vitest writes for `browsers`, each with the status of every file's one test there. */
  const report = (...browsers: ReadonlyArray<Readonly<Record<string, string>>>) =>
    Report.parse(
      Report.vitest("report.json"),
      JSON.stringify({
        testResults: browsers.flatMap((files) =>
          Object.entries(files).map(([name, status]) => ({
            name,
            status,
            message: "",
            assertionResults: [
              { ancestorTitles: [], title: `saves ${name}`, status, failureMessages: [] },
            ],
          })),
        ),
      }),
    ).map((r) => ({ ...r, file: r.file ?? null, message: r.message ?? null }));

  /** A run whose first job reports `first`, and whose job for the files that failed reports `second`. */
  const browsers = (
    first: ReturnType<typeof report>,
    second: ReturnType<typeof report>,
    failsWith?: string,
  ) => {
    const files = [...new Set(first.map((r) => r.file!))];
    const ran: Array<ReadonlyArray<string> | null> = [];

    return drive({
      steps: [
        {
          ...task,
          task: { ...task.task!, each: files.map((file) => ({ file, key: file, always: false })) },
        },
      ],
      work: (_, emit, _gate, job) => {
        ran.push(job.files);

        return emit({
          _tag: "Tests",
          results: ran.length === 1 ? first : second,
        } satisfies JobEvent);
      },
      result: () =>
        (ran.length > 1 && failsWith !== undefined) ||
        (ran.length === 1 ? first : second).some((r) => r.status === "failed")
          ? {
              _tag: "Failed",
              error: null,
              tag: "TaskFailed",
              message: ran.length > 1 && failsWith !== undefined ? failsWith : "failing tests",
              key: null,
            }
          : undefined,
      read: SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) =>
            sql`select file, status, superseded from tests where run_id = 'app-2' order by rowid`,
        ),
      ),
    }).pipe(Effect.map((done) => ({ ...done, ran, test: done.steps.get("test") })));
  };

  // A report as one that passed: a test failed only in the first browser, another only in the second.
  const mixed = report(
    { "card.test.ts": "failed", "account.test.ts": "passed", "ok.test.ts": "passed" },
    { "card.test.ts": "passed", "account.test.ts": "failed", "ok.test.ts": "passed" },
  );

  it.live("run a file again that failed in one browser, whichever browser came last", () =>
    Effect.gen(function* () {
      const both = { "card.test.ts": "passed", "account.test.ts": "passed" };
      const { ran, test } = yield* browsers(mixed, report(both, both));
      expect(ran[1]?.toSorted()).toEqual(["account.test.ts", "card.test.ts"]);
      expect(test).toMatchObject({
        status: "passed",
        tests: { passed: 6, failed: 0, flaky: 2 },
        files: { total: 3, ran: 3, flaky: 2 },
      });
    }),
  );

  it.live("fail a file that fails in one browser again, and keep no pass that calls it flaky", () =>
    Effect.gen(function* () {
      const { test, read } = yield* browsers(
        mixed,
        report(
          { "card.test.ts": "passed", "account.test.ts": "passed" },
          { "card.test.ts": "failed", "account.test.ts": "passed" },
        ),
      );

      expect(test).toMatchObject({
        status: "failed",
        tests: { passed: 5, failed: 1, flaky: 1 },
        files: { flaky: 1 },
      });
      const rows = read as ReadonlyArray<{ file: string; status: string }>;
      const history = (file: string) => rows.filter((t) => t.file === file).map((t) => t.status);
      expect(history("card.test.ts")).toEqual(["failed", "failed"]);
      expect(history("account.test.ts")).toEqual(["passed", "failed", "passed", "passed"]);
    }),
  );

  it.live("fail when the second job fails with only the other browser's passes", () =>
    Effect.gen(function* () {
      const { test } = yield* browsers(
        mixed,
        report({ "card.test.ts": "passed", "account.test.ts": "passed" }),
        "the browser didn't start",
      );

      expect(test).toMatchObject({
        status: "failed",
        error: { message: "the browser didn't start" },
      });
    }),
  );

  it.live("run a flaky file again in a later run, and take the others' results", () =>
    Effect.gen(function* () {
      const files: Array<ReadonlyArray<string> | null> = [];

      const each = ["flaky.test.ts", "steady.test.ts"].map((file) => ({
        file,
        key: file,
        always: false,
      }));

      const { status } = yield* drive({
        steps: [{ ...task, neverReuse: false, task: { ...task.task!, each } }],
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          for (const [file, was] of [
            ["flaky.test.ts", "flaky"],
            ["steady.test.ts", "passed"],
          ] as const)
            yield* sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at, provenance)
              values (${file}, 'app', 'test', ${file}, 'app-1', 'trusted', ${was}, 1, 1, 'default-branch')`;
        }),
        work: (_, _emit, _gate, job) => Effect.sync(() => void files.push(job.files)),
      });

      expect(status).toBe("passed");
      expect(files).toEqual([["flaky.test.ts"]]);
    }),
  );

  /** A report in which `reject.test.ts` passed its test, with the failed result a worker adds for its stray error. */
  const stray = (files: Readonly<Record<string, string>>) => [
    ...report({ ...files, "reject.test.ts": "passed" }),
    { ...result("(file)", "failed"), file: "reject.test.ts" },
  ];

  it.live("run a file with an error outside its tests again, alone and beside a failed test", () =>
    Effect.gen(function* () {
      const alone = yield* browsers(
        stray({ "ok.test.ts": "passed" }),
        report({ "reject.test.ts": "passed" }),
      );

      expect(alone.ran[1]).toEqual(["reject.test.ts"]);
      expect(alone.test).toMatchObject({ status: "passed", files: { flaky: 1 } });
      const red = stray({ "red.test.ts": "failed" });

      const again = yield* browsers(red, stray({ "red.test.ts": "passed" }));
      expect(again.ran[1]?.toSorted()).toEqual(["red.test.ts", "reject.test.ts"]);
      expect(again.test?.status).toBe("failed");

      const gone = yield* browsers(
        red,
        report({ "red.test.ts": "passed", "reject.test.ts": "passed" }),
      );

      expect(gone.test).toMatchObject({ status: "passed", files: { flaky: 2 } });
    }),
  );

  /** A run whose only job exits with 1, with what Vitest 5.1.2 wrote for it. */
  const failedCommand = (
    testResults: ReadonlyArray<unknown>,
    lines: ReadonlyArray<string>,
    files: ReadonlyArray<string>,
  ) => {
    const last = lastWords((text) => text);

    for (const line of lines) last.see(line);

    return drive({
      steps: [
        {
          ...task,
          task: { ...task.task!, each: files.map((file) => ({ file, key: file, always: false })) },
        },
      ],
      work: (_, emit) =>
        emit({
          _tag: "Tests",
          results: Report.parse(Report.vitest("r"), JSON.stringify({ testResults })).map((r) => ({
            ...r,
            file: r.file ?? null,
            message: r.message ?? null,
          })),
        } satisfies JobEvent),
      result: () => ({
        _tag: "Failed",
        error: null,
        tag: "TaskFailed",
        message: Calder.TaskFailed.make({ exitCode: 1, failures: [], ...last.said() }).message,
        key: null,
      }),
      read: SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`select file, status from file_results where run_id = 'app-2' order by file`,
        ),
      ),
    }).pipe(Effect.map((done) => ({ test: done.steps.get("test"), read: done.read })));
  };

  const passes = (name: string) => ({
    name,
    status: "passed",
    message: "",
    assertionResults: [{ title: "adds", status: "passed" }],
  });

  const fails = (name: string, message: string) => ({
    name,
    status: "failed",
    message,
    assertionResults: [],
  });

  it.live("fail a step for an error outside every test, and prove none of its files", () =>
    Effect.gen(function* () {
      const { test, read } = yield* failedCommand(
        [passes("pass.test.ts"), passes("reject.test.ts")],
        ["⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯", "Error: the save was lost", " Tests  2 passed (2)"],
        ["pass.test.ts", "reject.test.ts"],
      );

      expect(test).toMatchObject({
        status: "failed",
        error: { message: "exited with 1: Error: the save was lost" },
      });

      expect(read).toEqual([]);
    }),
  );

  it.live("fail a step for a file that doesn't load, and keep the other file's pass", () =>
    Effect.gen(function* () {
      const { test, read } = yield* failedCommand(
        [fails("load.test.ts", "Cannot find module './gone.ts'"), passes("pass.test.ts")],
        [],
        ["load.test.ts", "pass.test.ts"],
      );

      expect(test?.status).toBe("failed");
      expect(read).toEqual([
        { file: "load.test.ts", status: "failed" },
        { file: "pass.test.ts", status: "passed" },
      ]);
    }),
  );

  it.live("fail a step whose browser didn't start, though its file passed in another project", () =>
    Effect.gen(function* () {
      const { test, read } = yield* failedCommand(
        [passes("pass.test.ts"), fails("pass.test.ts", "")],
        ["⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯", "Error: browserType.launch: Failed to launch chromium"],
        ["pass.test.ts"],
      );

      expect(test).toMatchObject({
        status: "failed",
        error: { message: "exited with 1: Error: browserType.launch: Failed to launch chromium" },
      });

      expect(read).toEqual([]);
    }),
  );
});
