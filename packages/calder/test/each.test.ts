import { describe, expect, it } from "@effect/vitest";
import * as Each from "#/controller/Each.ts";

describe("Each", () => {
  it("splits files longest first onto the least loaded job", () => {
    const ms: Record<string, number> = {
      replay: 120_000,
      git: 60_000,
      mcp: 50_000,
      a: 1_000,
      b: 1_000,
    };

    const bins = Each.split(Object.keys(ms), (f) => ms[f]!, 3);
    expect(bins.map((b) => b.files)).toEqual([["replay"], ["git"], ["mcp", "a", "b"]]);
    expect(Each.split(["a"], () => 1, 6)).toHaveLength(1);
  });

  it("expects unknown files to take the median of known ones", () => {
    const duration = Each.durations([
      { file: "a", durationMs: 10 },
      { file: "a", durationMs: 30 },
      { file: "b", durationMs: 100 },
      { file: "c", durationMs: 1_000 },
    ]);

    expect(duration("a")).toBe(30);
    expect(duration("new")).toBe(100);
    expect(Each.durations([])("new")).toBe(5_000);
  });

  it("reads a file's outcome from its tests, or from a clean exit", () => {
    const tests: ReadonlyArray<Each.TestOutcome> = [
      { file: "ok.test.ts", suite: "", name: "a", status: "passed", durationMs: 5 },
      { file: "ok.test.ts", suite: "", name: "b", status: "skipped", durationMs: 0 },
      { file: "bad.test.ts", suite: "", name: "a", status: "passed", durationMs: 5 },
      { file: "bad.test.ts", suite: "", name: "b", status: "timeout", durationMs: 60_000 },
    ];

    const after = (clean: boolean) =>
      Object.fromEntries(
        [...Each.outcomes(["ok.test.ts", "bad.test.ts", "silent.test.ts"], tests, clean)].map(
          ([f, o]) => [f, o.status],
        ),
      );

    expect(after(false)).toEqual({
      "ok.test.ts": "passed",
      "bad.test.ts": "failed",
      "silent.test.ts": "unknown",
    });
    expect(after(true)["silent.test.ts"]).toBe("passed");
  });

  it("reads a file whose test failed and then passed when the job ran again as flaky, not failed", () => {
    const tests: ReadonlyArray<Each.TestOutcome> = [
      { file: "retried.test.ts", suite: "", name: "a", status: "failed", durationMs: 5, report: 1 },
      { file: "broken.test.ts", suite: "", name: "a", status: "failed", durationMs: 5, report: 1 },
      { file: "retried.test.ts", suite: "", name: "a", status: "passed", durationMs: 5, report: 2 },
      { file: "broken.test.ts", suite: "", name: "a", status: "failed", durationMs: 5, report: 2 },
    ];

    const outcomes = Each.outcomes(["retried.test.ts", "broken.test.ts"], tests, false);
    expect(outcomes.get("retried.test.ts")).toEqual({ status: "flaky", ms: 5 });
    expect(outcomes.get("broken.test.ts")?.status).toBe("failed");
  });

  it("forgets that a file didn't load or finish once a later report has its tests", () => {
    const tests = (["failed", "unfinished"] as const).flatMap((status, i) => [
      { file: `${i}.test.ts`, suite: "", name: "(file)", status, durationMs: 0, report: 1 },
      {
        file: `${i}.test.ts`,
        suite: "",
        name: "a",
        status: "passed" as const,
        durationMs: 5,
        report: 2,
      },
    ]);

    const files = ["0.test.ts", "1.test.ts"];
    expect([...Each.outcomes(files, tests, true).values()].map((o) => o.status)).toEqual([
      "flaky",
      "passed",
    ]);
  });

  it("takes a failure of another job's file for why the command failed", () => {
    const passed = { suite: "", name: "a", status: "passed" as const, durationMs: 5 };
    const mine = { ...passed, file: "pair.test.ts" };

    const status = (...tests: ReadonlyArray<Each.TestOutcome>) =>
      Each.outcomes(["pair.test.ts"], tests, false).get("pair.test.ts")?.status;

    expect(status(mine, { ...passed, file: "pair.test.tsx", status: "failed" })).toBe("passed");
    expect(status(mine, { ...passed, file: "pair.test.tsx" })).toBe("unknown");
    expect(status(mine, { ...passed, file: null, status: "failed" })).toBe("unknown");
  });
});
