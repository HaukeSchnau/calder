import { Report } from "@calder-ci/core";
import * as Tests from "./Tests.ts";

/** How a task with `each` splits its files into jobs and reads what happened to each file. */

export interface TestOutcome extends Tests.TestRecord {
  readonly durationMs: number;
}

export type FileStatus = "passed" | "flaky" | "failed" | "unfinished" | "unknown";

const median = (xs: ReadonlyArray<number>) =>
  [...xs].toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** A file's expected duration from its recent ones; files never seen get the median of the others. */
export const durations = (
  history: ReadonlyArray<{ readonly file: string; readonly durationMs: number }>,
) => {
  const byFile = new Map<string, Array<number>>();

  for (const h of history) byFile.set(h.file, [...(byFile.get(h.file) ?? []), h.durationMs]);
  const medians = new Map([...byFile].map(([file, ms]) => [file, median(ms)]));
  const fallback = medians.size > 0 ? median([...medians.values()]) : 5_000;

  return (file: string) => medians.get(file) ?? fallback;
};

/** Longest first onto the least loaded job, at most `count` jobs and never an empty one. */
export const split = (
  files: ReadonlyArray<string>,
  duration: (file: string) => number,
  count: number,
) => {
  const bins = Array.from({ length: Math.max(1, Math.min(count, files.length)) }, () => ({
    files: [] as Array<string>,
    ms: 0,
  }));

  for (const file of [...files].toSorted(
    (a, b) => duration(b) - duration(a) || a.localeCompare(b),
  )) {
    const bin = bins.reduce((least, b) => (b.ms < least.ms ? b : least));
    bin.files.push(file);
    bin.ms += duration(file);
  }

  return bins;
};

/** In how many projects, such as browsers, a job ran `file`: its report lists a test once for each. */
export const projects = (file: string, tests: ReadonlyArray<TestOutcome>) =>
  Math.max(0, ...tests.filter((t) => t.file === file).map((t) => (t.copy ?? 0) + 1));

/**
 * What a job's report says about each of its files, by each test's last outcome when the job ran it
 * more than once: a failed test fails the file; one the test run ended before is unfinished, whatever
 * tests of it passed, such as in another browser; one that failed before it passed makes it flaky; any
 * result, or a job that exited cleanly, passes it; a file the report doesn't mention after a failed job
 * is unknown. When the job failed and no file says why, such as for an error outside every test, all are.
 */
export const outcomes = (
  files: ReadonlyArray<string>,
  tests: ReadonlyArray<TestOutcome>,
  exitedCleanly: boolean,
) => {
  // What a report says about a whole file has no later record when the job ran the file again and it passed.
  const latest = Tests.outcomes(tests).filter(
    (t) => !t.superseded && !(exitedCleanly && t.name === Report.wholeFile),
  );

  const said = new Map(
    files.map((file) => {
      const mine = latest.filter((t) => t.file === file);

      const status: FileStatus = mine.some(Tests.failing)
        ? "failed"
        : mine.some((t) => t.status === "unfinished")
          ? "unfinished"
          : mine.some((t) => t.flaky)
            ? "flaky"
            : mine.length > 0 || exitedCleanly
              ? "passed"
              : "unknown";

      return [file, { status, ms: mine.reduce((sum, t) => sum + t.durationMs, 0) }] as const;
    }),
  );

  const explained = [...said.values()].some((o) => o.status !== "passed" && o.status !== "flaky");

  return exitedCleanly || explained
    ? said
    : new Map([...said].map(([file, o]) => [file, { ...o, status: "unknown" as const }]));
};
