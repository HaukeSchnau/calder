// Who may take a result, footprint record or plan, by the pool of the run that made it (Trust.ts).
import { describe, expect, it } from "vite-plus/test";
import * as Rows from "#/controller/Rows.ts";
import * as Trust from "#/controller/Trust.ts";

const run = (trust: "trusted" | "pr", fork: 0 | 1, event: unknown) =>
  Rows.provenanceOf({ trust, fork, event: JSON.stringify(event) }, "main");

describe("provenance", () => {
  it("is the pool the run's jobs ran in", () => {
    expect(run("trusted", 0, { _tag: "Push", branch: "main" })).toBe("default-branch");
    expect(run("trusted", 0, { _tag: "Schedule", cron: "0 * * * *" })).toBe("default-branch");
    expect(run("trusted", 0, { _tag: "Manual", inputs: {}, branch: "main" })).toBe(
      "default-branch",
    );
    expect(run("trusted", 0, { _tag: "Push", branch: "feature" })).toBe("trusted");
    expect(run("pr", 0, { _tag: "PullRequest", number: 7 })).toBe("pr");
    expect(run("pr", 1, { _tag: "PullRequest", number: 7 })).toBe("fork");
  });

  it("lets only the default branch's and same-repo pull requests' runs record", () => {
    expect(
      ["default-branch", "trusted", "pr", "fork"].filter((p) => Trust.records(p as never)),
    ).toEqual(["default-branch", "pr"]);
  });

  it("gives every run trusted runs' results, and same-repo pull requests' to pull requests, forks and trusted runs that reuse all", () => {
    expect(Trust.reusable("default-branch", "result", "builds")).toEqual([
      "default-branch",
      "trusted",
    ]);
    expect(Trust.reusable("trusted", "result", "all")).toEqual(["default-branch", "trusted", "pr"]);
    expect(Trust.reusable("pr", "result", "none")).toEqual(["default-branch", "trusted", "pr"]);
    expect(Trust.reusable("fork", "result", "builds")).toEqual(["default-branch", "trusted", "pr"]);
  });

  it("gives same-repo pull requests' records to other same-repo pull requests only", () => {
    expect(Trust.reusable("pr", "record")).toEqual(["default-branch", "pr"]);

    for (const reader of ["default-branch", "trusted", "fork"] as const)
      expect(Trust.reusable(reader, "record")).toEqual(["default-branch"]);
  });

  it("gives a same-repo pull request plans whole, and the rest only the attributes a trusted run may take", () => {
    expect(Trust.planned("pr", "pr")).toBe("whole");
    expect(Trust.planned("pr", "default-branch")).toBe("whole");
    expect(Trust.planned("default-branch", "pr")).toBe("marked");
    expect(Trust.planned("fork", "pr")).toBe("marked");
    expect(Trust.planned("trusted", "default-branch")).toBe("marked");
    expect(Trust.planned("pr", "trusted")).toBe("none");
    expect(Trust.planned("default-branch", "fork")).toBe("none");
  });
});
