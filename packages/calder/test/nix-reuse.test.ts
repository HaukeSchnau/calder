// Test files that call the host's Nix are reused only under a version a host that may run them has.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import { compatibility, type PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** Checks the same files under the same keys as every other step of these runs, on an agent. */
const test = (name: string, after: ReadonlyArray<string> = []): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  after,
  detail: name,
  task: {
    shell: null,
    keyBase: "test",
    inputs: [],
    interpolates: [],
    shards: null,
    each: [
      { file: "nix.test.ts", key: "nix", always: false, nix: true },
      { file: "plain.test.ts", key: "plain", always: false },
    ],
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: "aarch64-linux",
  },
});

const agent = (name: string): AgentUsage => ({
  name,
  platform: "aarch64-linux",
  slots: 1,
  running: 0,
  connected: true,
  graced: false,
  switching: false,
  build: "b",
  compatibility,
  current: true,
  evaluator: false,
  evaluates: false,
  portableOnly: false,
  pools: ["trusted", "default-branch"],
  deploys: null,
  free: 1,
  builds: 0,
  freeBuilds: 0,
  memory: null,
  each: null,
  room: null,
  first: false,
  stale: false,
  refusing: null,
  refusingBuilds: null,
  leftAt: null,
  live: false,
  host: null,
});

const old = "nix (Nix) 2.34.9";
const upgraded = "nix (Nix) 2.35.6";

/** A task without test files, whose job tells the controller its agent's version as every task's does. */
const lint = (name: string, after: string): PlannedStep => ({
  ...test(name, [after]),
  task: { ...test(name).task!, keyBase: name, each: null },
});

describe("a test file that calls the host's Nix", () => {
  it.live("is reused under the same Nix version and runs again under another", () =>
    Effect.gen(function* () {
      let nix = old;
      const files = new Map<string, ReadonlyArray<string> | null>();

      const { status, jobs, steps } = yield* drive({
        steps: [
          test("first"),
          test("same", ["first"]),
          lint("upgrade", "same"),
          test("after", ["upgrade"]),
          test("settled", ["after"]),
        ],
        agents: () => [agent("agent")],
        work: (name, emit, _gate, job) => {
          if (name === "upgrade") nix = upgraded;
          files.set(name, job.files);

          return emit({ _tag: "Nix", version: nix });
        },
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["first", "upgrade", "after"]);
      expect(files.get("first")).toHaveLength(2);
      // The file that never calls Nix keeps its result.
      expect(files.get("after")).toEqual(["nix.test.ts"]);
      expect(steps.get("settled")?.status).toBe("reused");
    }),
  );

  it.live(
    "follows the Nix version of the controller's host, whose jobs change before it restarts",
    () =>
      Effect.gen(function* () {
        const here = (planned: PlannedStep) => ({
          ...planned,
          task: { ...planned.task!, platform: null },
        });

        const { status, jobs } = yield* drive({
          steps: [
            here(test("first")),
            here(test("same", ["first"])),
            here(lint("upgrade", "same")),
            here(test("after", ["upgrade"])),
            here(test("settled", ["after"])),
          ],
          work: (name, emit) => emit({ _tag: "Nix", version: name === "first" ? old : upgraded }),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["first", "upgrade", "after"]);
      }),
  );

  it.live("runs once more for an upgrade, however long agents have different versions", () =>
    Effect.gen(function* () {
      let connected = ["srv", "tower"];

      const { status, jobs } = yield* drive({
        steps: [
          test("first"),
          lint("srv-upgraded", "first"),
          test("mixed", ["srv-upgraded"]),
          lint("tower-left", "mixed"),
          test("upgraded", ["tower-left"]),
          lint("tower-back", "upgraded"),
          test("mixed-again", ["tower-back"]),
        ],
        agents: () => connected.map(agent),
        agentOf: (name) => (name === "first" ? "tower" : "srv"),
        work: (name, emit) => {
          if (name === "tower-left") connected = ["srv"];

          if (name === "tower-back") connected = ["srv", "tower"];

          return emit({ _tag: "Nix", version: name === "first" ? old : upgraded });
        },
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["first", "srv-upgraded", "tower-left", "upgraded", "tower-back"]);
    }),
  );
});
