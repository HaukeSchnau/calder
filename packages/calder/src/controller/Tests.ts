import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A step's test records in the order they ran: a test runs more than once when `Step.retry` repeats
 * the task or a task with `each` runs its failed files again. Each test counts once, with its last outcome.
 */

export interface TestRecord {
  readonly suite: string;
  readonly name: string;
  readonly file: string | null;
  /** `unfinished`: a whole file, whose tests didn't all run since the test run ended before them. */
  readonly status: "passed" | "failed" | "skipped" | "timeout" | "unfinished";
  /** Which of its report's results with this name it is: a test runs once per browser, under one name. */
  readonly copy?: number | undefined;
}

const id = (t: TestRecord) => JSON.stringify([t.file, t.suite, t.name, t.copy ?? 0]);

export const failing = (t: Pick<TestRecord, "status">) =>
  t.status === "failed" || t.status === "timeout";

/** Marks the records a later record of the same test superseded, and the last ones of tests that failed before they passed. */
export const outcomes = <T extends TestRecord>(records: ReadonlyArray<T>) => {
  const last = new Map(records.map((t, i) => [id(t), i]));
  const failedOnce = new Set(records.filter(failing).map(id));

  return records.map((t, i) => {
    const superseded = last.get(id(t)) !== i;

    return {
      ...t,
      superseded,
      flaky: !superseded && t.status === "passed" && failedOnce.has(id(t)),
    };
  });
};

const named = (t: Pick<TestRecord, "suite" | "name">) => JSON.stringify([t.suite, t.name]);

/**
 * The records of a step's tests that the tests table keeps: all but the passes of tests that failed neither
 * in this step nor in the project's runs within retention. Those were 99.9% of the records, about 8,000 per
 * t3code run, and the step's counts hold them. A test's history and its flaky mark (Ui.ts `flakyKeys`)
 * read the passes of tests that failed, which stay. A test that fails for the first time has no passes
 * before it, and a rerun in place drops the step's earlier records, a failure that was the test's only
 * one included, so the rerun's pass goes too. A file that didn't finish is no test, and the step's error
 * counts those. Nor do the passes of a test that ended failed in another browser stay, or its history, which
 * has one name for both, would call it flaky.
 */
export const kept = <T extends TestRecord>(project: string, records: ReadonlyArray<T>) =>
  Effect.gen(function* () {
    const ran = records.filter((t) => t.status !== "unfinished");

    if (!ran.some((t) => t.status === "passed")) return ran;
    const sql = yield* SqlClient.SqlClient;

    // The partial index tests_failed holds only failures, so this reads those, not every pass.
    const failed = yield* sql<{
      suite: string;
      name: string;
    }>`select distinct suite, name from tests where project = ${project} and status in ('failed', 'timeout')`;

    const keep = new Set([...failed.map(named), ...records.filter(failing).map(named)]);

    for (const t of outcomes(records)) if (!t.superseded && failing(t)) keep.delete(named(t));

    return ran.filter((t) => t.status !== "passed" || keep.has(named(t)));
  });

export const count = (records: ReadonlyArray<TestRecord>) => {
  const latest = outcomes(records).filter((t) => !t.superseded);

  return {
    passed: latest.filter((t) => t.status === "passed").length,
    failed: latest.filter(failing).length,
    skipped: latest.filter((t) => t.status === "skipped").length,
    flaky: latest.filter((t) => t.flaky).length,
  };
};
