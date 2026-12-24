// A step whose worker ended without a result, such as one an agent lost, runs again a bounded number of
// times, queued while it waits, and the controller enforces the step's timeout on every job.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import * as Rows from "#/controller/Rows.ts";
import { compatibility, type JobResult, type PlannedStep } from "#/Protocol.ts";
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

      const { status, jobs, steps, ranks } = yield* drive({
        steps: [task("knip")],
        before: (name) =>
          Effect.map(Rows.loadStep("app-2", name), (row) => void seen.push(row!.status)),
        result: () => (tries++ === 0 ? exited : undefined),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["knip", "knip"]);
      // t3code-1961's knip showed "running" for 42 minutes while its second attempt waited for a slot.
      expect(seen).toEqual(["queued", "queued"]);
      // The second attempt keeps the first one's place in the queue.
      expect(ranks[0]?.since).toBeTypeOf("number");
      expect(ranks[1]?.since).toBe(ranks[0]?.since);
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

describe("a step that queued before a restart", () => {
  it.live("keeps its place", () =>
    Effect.gen(function* () {
      const { ranks } = yield* drive({
        steps: [task("test")],
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`create trigger queued_before after insert on steps begin
            update steps set status = 'queued', queued_at = 1234 where name = new.name; end`;
        }),
        result: () => undefined,
      });

      expect(ranks).toMatchObject([{ step: "test", since: 1234 }]);
    }),
  );
});

describe("a step of a pull request the merge queue brought up to date", () => {
  it.live("goes before other work, since every other merge waits for its run", () =>
    Effect.gen(function* () {
      const merging = (status: string) =>
        drive({
          steps: [task("test")],
          event: { _tag: "PullRequest", number: 7, base: "main", head: "x" },
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`insert into merges (project, pr, base, status, requested_at)
              values ('app', 7, 'main', ${status}, 1)`;
          }),
          result: () => undefined,
        });

      expect((yield* merging("updating")).ranks).toMatchObject([{ step: "test", head: true }]);
      expect((yield* merging("waiting")).ranks).toMatchObject([{ step: "test", head: false }]);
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
          attempts: 2,
          error: { message: "the worker failed to run: boom (attempt 2 of 2)" },
        });
      }),
  );
});

// studienbuch-1852's runtime-ios on 2 Dec: its worker on srv-2 exited without a result, and the run failed.
const exitedHere: JobResult = {
  _tag: "Died",
  message: "the worker exited without a result (exit-code)",
  exited: true,
};

const tower: AgentUsage = {
  name: "tower",
  platform: "x86_64-linux",
  slots: 4,
  running: 0,
  connected: true,
  graced: false,
  build: "b",
  compatibility,
  current: true,
  evaluator: false,
  evaluates: false,
  portableOnly: false,
  pools: ["trusted", "default-branch"],
  deploys: null,
  memory: null,
  each: null,
  host: null,
  live: true,
  free: 4,
  room: null,
  first: false,
  stale: false,
  refusing: null,
  refusingBuilds: null,
  leftAt: null,
  builds: 0,
  freeBuilds: 0,
};

describe("a step whose worker exited here without a result", () => {
  it.live("runs once more, on an agent that has room by then, and shows it ran twice", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { status, jobs, steps, placements } = yield* drive({
        steps: [task("runtime-ios")],
        // No agent had room when it first ran.
        agents: () => (tries === 0 ? [] : [tower]),
        result: () => (tries++ === 0 ? exitedHere : undefined),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["runtime-ios", "runtime-ios"]);
      expect(placements.get("runtime-ios")).toMatchObject({ remote: true });
      expect(steps.get("runtime-ios")).toMatchObject({ status: "passed", attempts: 2 });
    }),
  );

  it.live("dies when it exits so again, saying it ran twice", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [task("runtime-ios")],
        result: () => exitedHere,
      });

      expect(status).toBe("failed");
      expect(jobs).toEqual(["runtime-ios", "runtime-ios"]);
      expect(steps.get("runtime-ios")).toMatchObject({
        status: "died",
        attempts: 2,
        error: {
          tag: "Died",
          message: "the worker exited without a result (exit-code) (attempt 2 of 2)",
        },
      });
    }),
  );

  it.live("ends when the agent it runs on then loses it", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { jobs, steps } = yield* drive({
        steps: [task("runtime-ios")],
        agents: () => (tries === 0 ? [] : [tower]),
        result: () => (tries++ === 0 ? exitedHere : exited),
      });

      expect(jobs).toEqual(["runtime-ios", "runtime-ios"]);
      expect(steps.get("runtime-ios")).toMatchObject({
        status: "died",
        attempts: 2,
        error: { message: `${exited.message} (attempt 2 of 2)` },
      });
    }),
  );

  it.live("ends when the controller restarted during its second attempt and that exits too", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [task("runtime-ios")],
        adoptedSteps: [{ step: "runtime-ios" }],
        resume: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update steps set status = 'running', started_at = 1, attempts = 2 where run_id = 'app-2' and name = 'runtime-ios'`;
        }),
        agents: () => [tower],
        result: () => exitedHere,
      });

      expect(jobs).toEqual(["runtime-ios (adopted)"]);
      expect(steps.get("runtime-ios")).toMatchObject({
        status: "died",
        attempts: 2,
        error: { message: `${exitedHere.message} (attempt 2 of 2)` },
      });
    }),
  );

  it.live("keeps a lost job's third attempt when the controller restarted during its second", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { jobs, steps } = yield* drive({
        steps: [task("knip")],
        adoptedSteps: [{ step: "knip" }],
        resume: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update steps set status = 'running', started_at = 1, attempts = 2 where run_id = 'app-2' and name = 'knip'`;
        }),
        result: () => (tries++ === 0 ? exited : undefined),
      });

      expect(jobs).toEqual(["knip (adopted)", "knip"]);
      expect(steps.get("knip")).toMatchObject({ status: "passed", attempts: 3 });
    }),
  );

  it.live("ends a lost job resumed past its last attempt", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [task("knip")],
        adoptedSteps: [{ step: "knip" }],
        // Two losses, then a death's retry, before the controller restarted.
        resume: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update steps set status = 'running', started_at = 1, attempts = 4 where run_id = 'app-2' and name = 'knip'`;
        }),
        result: () => exited,
      });

      expect(jobs).toEqual(["knip (adopted)"]);
      expect(steps.get("knip")).toMatchObject({
        status: "died",
        error: { message: `${exited.message} (attempt 4 of 4)` },
      });
    }),
  );

  it.live("doesn't run again when it holds a deploy lease, which it may have used", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [{ ...task("upload"), task: { ...task("upload").task!, lease: true } }],
        result: () => exitedHere,
      });

      expect(jobs).toEqual(["upload"]);
      expect(steps.get("upload")).toMatchObject({
        status: "died",
        error: { message: exitedHere.message },
      });
    }),
  );

  it.live("is the only failure that runs again here: a failed test and an OOM kill don't", () =>
    Effect.gen(function* () {
      const { jobs, steps } = yield* drive({
        steps: [task("test-server"), task("static")],
        result: (name): JobResult =>
          name === "test-server"
            ? {
                _tag: "Failed",
                error: null,
                tag: "TestsFailed",
                message: "1 test failed",
                key: null,
              }
            : { _tag: "Died", message: "the worker ran out of memory and was killed" },
      });

      expect(jobs.toSorted()).toEqual(["static", "test-server"]);
      expect(steps.get("test-server")).toMatchObject({ status: "failed" });
      expect(steps.get("static")).toMatchObject({ status: "died" });
      expect(steps.get("test-server")?.attempts).toBeLessThan(2);
      expect(steps.get("static")?.attempts).toBeLessThan(2);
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
