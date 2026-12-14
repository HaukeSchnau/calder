import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const action = (name: string, preview: boolean): PlannedStep => ({
  ...step,
  name,
  kind: "action",
  needs: [],
  detail: name,
  action: { deploy: false, secrets: [], preview },
});

// The test controller is x86_64-linux.
const reaching: PlannedStep = {
  ...step,
  name: "e2e",
  kind: "task",
  needs: [],
  detail: "e2e",
  task: {
    shell: "devShells.x86_64-linux.ci",
    keyBase: "e2e",
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
    offload: true,
    systems: ["aarch64-linux"],
    preview: false,
    lease: false,
    reach: ["*.studienbuch.schnau.dev"],
  },
};

const pullRequest = {
  _tag: "PullRequest",
  number: 5,
  base: "main",
  head: "feature",
  fork: false,
} as const;

describe("a pull request's preview", () => {
  it.live(
    "runs its actions as trusted jobs, for the network, and the pull request's other actions sandboxed",
    () =>
      Effect.gen(function* () {
        const { status, pools } = yield* drive({
          steps: [action("preview-url", true), action("summary", false)],
          event: { _tag: "PullRequest", number: 5, base: "main", head: "feature", fork: false },
        });

        expect(status).toBe("passed");
        expect(pools.get("preview-url")).toBe("trusted");
        expect(pools.get("summary")).toBe("pr");
      }),
  );

  it.live("from a fork runs every action sandboxed, in the forks' own pool", () =>
    Effect.gen(function* () {
      const { pools } = yield* drive({
        steps: [action("preview-url", true), action("summary", false)],
        event: { _tag: "PullRequest", number: 5, base: "main", head: "feature", fork: true },
      });

      // A same-repo pull request's jobs never read what a fork's job wrote, so the default branch may take their plans.
      expect(pools.get("preview-url")).toBe("fork");
      expect(pools.get("summary")).toBe("fork");
    }),
  );

  it.live(
    "task reaches the hosts its project's reach covers from the sandbox, on an agent only",
    () =>
      Effect.gen(function* () {
        const { status, pools, placements } = yield* drive({
          steps: [reaching],
          event: pullRequest,
          project: { reach: ["*.schnau.dev"] },
        });

        expect(status).toBe("passed");
        expect(pools.get("e2e")).toBe("pr");
        // No agent has a free slot, and it waits for one all the same: this host's egress proxy has no reach.
        expect(placements.get("e2e")).toEqual({
          remote: true,
          offload: false,
          systems: ["aarch64-linux"],
          reach: ["*.studienbuch.schnau.dev"],
        });
      }),
  );

  it.live("task that reaches a host its project's reach doesn't cover dies before it runs", () =>
    Effect.gen(function* () {
      const { status, jobs, steps } = yield* drive({
        steps: [reaching],
        event: pullRequest,
        project: { reach: ["pr-5.studienbuch.schnau.dev"] },
      });

      expect(status).toBe("failed");
      expect(jobs).not.toContain("e2e");
      expect(steps.get("e2e")).toMatchObject({
        status: "died",
        error: {
          message:
            "e2e reaches *.studienbuch.schnau.dev, which the project's reach (pr-5.studienbuch.schnau.dev) doesn't cover",
        },
      });
    }),
  );

  it.live("task that runs on agents only dies as a preview's, whose secrets stay here", () =>
    Effect.gen(function* () {
      const { reach: _, ...task } = reaching.task!;

      const { status, jobs, steps } = yield* drive({
        steps: [{ ...reaching, task: { ...task, preview: true, agentsOnly: true } }],
        event: pullRequest,
      });

      expect(status).toBe("failed");
      expect(jobs).not.toContain("e2e");
      expect(steps.get("e2e")).toMatchObject({
        status: "died",
        error: {
          message:
            "a preview task gets secrets, which stay on x86_64-linux, so it can't run on agents only",
        },
      });
    }),
  );

  it.live("task runs as any other in a trusted run, whose network reaches its hosts anyway", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({ steps: [reaching] });

      expect(status).toBe("passed");
      expect(placements.get("e2e")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );
});
