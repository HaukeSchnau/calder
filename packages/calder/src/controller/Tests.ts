import { Report } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A step's test records in the order they ran: a test runs more than once when `Step.retry` repeats
 * the task or a task with `each` runs its failed files again, each time in a report of its own. Within one
 * report, results of one name are different tests, such as one test in two browsers, which Vitest doesn't
 * name. A test counts with its outcomes in the last report that has it.
 */

export interface TestRecord {
  readonly suite: string;
  readonly name: string;
  readonly file: string | null;
  /** `unfinished`: a whole file, whose tests didn't all run since the test run ended before them. */
  readonly status: "passed" | "failed" | "skipped" | "timeout" | "unfinished";
  /** The number of the report it came in, which rises as the controller hears them. */
  readonly report?: number;
}

const id = (t: TestRecord) => JSON.stringify([t.file, t.suite, t.name]);

export const failing = (t: Pick<TestRecord, "status">) =>
  t.status === "failed" || t.status === "timeout";

/**
 * Marks the records a later report superseded, and as flaky as many passes of a test as fewer of its results
 * failed than in an earlier report. What a report says about a whole file stands until a later one has the file.
 */
export const outcomes = <T extends TestRecord>(records: ReadonlyArray<T>) => {
  const reportOf = (t: TestRecord) => t.report ?? 0;
  const newest = new Map<string, number>();
  const note = (key: string, t: T) => newest.set(key, Math.max(newest.get(key) ?? 0, reportOf(t)));
  const failed = new Map<string, Map<number, number>>();

  for (const t of records) {
    note(id(t), t);
    note(`file ${t.file}`, t);

    if (failing(t)) {
      const reports = failed.get(id(t)) ?? new Map<number, number>();
      failed.set(id(t), reports.set(reportOf(t), (reports.get(reportOf(t)) ?? 0) + 1));
    }
  }

  const recovered = new Map(
    [...failed].map(([key, reports]) => {
      const last = newest.get(key)!;
      const before = [...reports].flatMap(([report, count]) => (report < last ? [count] : []));

      return [key, Math.max(0, ...before) - (reports.get(last) ?? 0)];
    }),
  );

  return records.map((t) => {
    const key = t.name === Report.wholeFile && t.file !== null ? `file ${t.file}` : id(t);
    const superseded = reportOf(t) < newest.get(key)!;
    const left = recovered.get(id(t)) ?? 0;
    const flaky = !superseded && t.status === "passed" && left > 0;

    if (flaky) recovered.set(id(t), left - 1);

    return { ...t, superseded, flaky };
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
