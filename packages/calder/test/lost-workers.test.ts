// A step whose worker ended without a result, such as one an agent lost, runs again a bounded number of
// times, queued while it waits, and the controller enforces the step's timeout on every job.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as Rows from "#/controller/Rows.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const task = (name: string, timeout?: number): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  detail: name,
  ...(timeout === undefined ? {} : { timeout }),
  task: {
    shell: "devShells.x86_64-linux.ci",
    keyBase: name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
    offload: true,
    preview: false,
    lease: false,
  },
});

// t3code-1961's knip on 3 Dec: tower ran out of memory, and its worker exited before it sent a result.
const exited: JobResult = {
  _tag: "Lost",
  message: "the worker exited with 1 on the agent without a result",
};

describe("a step whose worker ended without a result", () => {
  it.live("runs again, and nothing shows it running while it waits", () =>
    Effect.gen(function* () {
      let tries = 0;
      const seen: Array<string> = [];

      const { status, jobs, steps } = yield* drive({
        steps: [task("knip")],
        before: (name) =>
          Effect.map(Rows.loadStep("app-2", name), (row) => void seen.push(row!.status)),
        result: () => (tries++ === 0 ? exited : undefined),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["knip", "knip"]);
      // t3code-1961's knip showed "running" for 42 minutes while its second attempt waited for a slot.
      expect(seen).toEqual(["queued", "queued"]);
      expect(steps.get("knip")?.status).toBe("passed");
    }),
  );

  it.live("dies after its third attempt, saying why and that it gave up", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [task("knip")],
        result: () => exited,
      });

      expect(status).toBe("failed");
      expect(jobs).toEqual(["knip", "knip", "knip"]);
      expect(steps.get("knip")).toMatchObject({
        status: "died",
        error: {
          tag: "Died",
          message: "the worker exited with 1 on the agent without a result (attempt 3 of 3)",
        },
      });
    }),
  );
});

describe("a step whose worker died on an agent", () => {
  it.live(
    "runs once more, not three times, since the worker may have reported its own defect",
    () =>
      Effect.gen(function* () {
        const { jobs, steps } = yield* drive({
          // The test controller is x86_64-linux, so this task's jobs go to an agent.
          steps: [
            { ...task("smoke"), task: { ...task("smoke").task!, platform: "aarch64-linux" } },
          ],
          result: () => ({ _tag: "Died", message: "the worker failed to run: boom" }),
        });

        expect(jobs).toEqual(["smoke", "smoke"]);
        expect(steps.get("smoke")).toMatchObject({
          status: "died",
          error: { message: "the worker failed to run: boom" },
        });
      }),
  );
});

describe("a step's timeout", () => {
  it.live("goes with each of its jobs, so the controller enforces it on its own clock", () =>
    Effect.gen(function* () {
      const { timeouts } = yield* drive({
        steps: [task("test-server", 45 * 60_000), task("lint")],
      });

      expect(timeouts.get("test-server")).toBe(45 * 60_000);
      expect(timeouts.get("lint")).toBeUndefined();
    }),
  );
});
