import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { taskKey } from "#/Keys.ts";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";
import { insertRun } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const task = (each: NonNullable<PlannedStep["task"]>["each"] = null): PlannedStep => ({
  ...step,
  name: "build",
  kind: "task",
  needs: [],
  detail: "build",
  task: {
    shell: null,
    keyBase: "build",
    inputs: [],
    interpolates: [],
    shards: null,
    each,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
  },
});

/** A result of the key `build` that a run of `project` made, `app` being the project whose step looks. */
const made = (project: string, status: "passed" | "failed" = "passed") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // `app-1` is there already (drive.ts).
    const id = `${project}-${project === "app" ? 0 : 1}`;
    yield* insertRun(id, { at: 1 });
    yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status, provenance)
      values (${taskKey("build", {}, null)}, ${id}, 'build', 'trusted', '"earlier"', '{}', 1, ${status}, 'default-branch')`;
    yield* sql`insert into file_results (key, project, step, file, run_id, trust, status, duration_ms, created_at, provenance)
      values ('file-a', ${project}, 'build', 'a.test.ts', ${id}, 'trusted', 'passed', 1, 1, 'default-branch')`;
  }).pipe(Effect.orDie);

describe("a step's earlier result", () => {
  it.live("counts from a run of its own project", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({ steps: [task()], seed: made("app") });

      expect(jobs).not.toContain("build");
      expect(steps.get("build")).toMatchObject({ status: "reused", reusedFrom: { id: "app-0" } });
    }),
  );

  it.live("doesn't count from another project's run with the same key", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({ steps: [task()], seed: made("other") });

      expect(jobs).toContain("build");
      expect(steps.get("build")?.status).toBe("passed");
    }),
  );

  it.live.each([
    ["app", "app-0"],
    ["other", undefined],
  ] as const)(
    "says it ended differently only against its own project: %s's",
    ([project, against]) =>
      Effect.gen(function* () {
        const { steps } = yield* drive({ steps: [task()], seed: made(project, "failed") });

        expect(steps.get("build")?.status).toBe("passed");
        expect(steps.get("build")?.contradicts?.id).toBe(against);
      }),
  );

  const files = [
    { file: "a.test.ts", key: "file-a", always: false },
    { file: "b.test.ts", key: "file-b", always: false },
  ];

  it.live.each([
    ["app", [["b.test.ts"]]],
    ["other", [["a.test.ts", "b.test.ts"]]],
  ] as const)("of a test file counts from its own project alone: %s's", ([project, ran]) =>
    Effect.gen(function* () {
      const checked: Array<ReadonlyArray<string>> = [];

      yield* drive({
        steps: [task(files)],
        seed: made(project),
        result: (_name, job) => {
          checked.push([...(job.files ?? [])].toSorted());

          return undefined;
        },
      });

      expect(checked).toEqual(ran);
    }),
  );
});
