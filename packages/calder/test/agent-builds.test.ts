import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import { compatibility, type JobResult, type PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const build = (name: string, system: string): PlannedStep => ({
  ...step,
  name,
  kind: "build",
  needs: [],
  detail: `checks.${system}.${name}`,
  build: {
    attr: `checks.${system}.${name}`,
    drv: `/nix/store/00000000000000000000000000000000-${name}.drv`,
    out: `/nix/store/00000000000000000000000000000000-${name}`,
    system,
  },
});

/** An agent that builds `builds` at once, `free` of them free now. */
const builder = (
  name: string,
  platform: string,
  builds: number,
  free = builds,
  pools: AgentUsage["pools"] = ["trusted", "default-branch"],
  refusingBuilds: string | null = null,
): AgentUsage => ({
  name,
  platform,
  slots: 2,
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
  pools,
  deploys: null,
  free: 2,
  builds,
  freeBuilds: refusingBuilds === null ? free : 0,
  memory: null,
  each: null,
  room: null,
  host: null,
  live: false,
  first: false,
  stale: false,
  refusing: null,
  refusingBuilds,
  leftAt: null,
});

/**
 * A binary cache that serves a build's output once its job ran, as an agent's worker publishes it, unless
 * `lacks`; records what the controller publishes into it.
 */
const cacheOf = (lacks = false) => {
  const published: Array<string> = [];
  let built = false;

  return {
    published,
    built: Effect.sync(() => void (built = true)),
    cache: {
      has: () => Effect.sync(() => built && !lacks),
      publish: (path: string) => Effect.sync(() => void published.push(path)),
      pin: unused,
    },
  };
};

const passed = (out: string): JobResult => ({ _tag: "Passed", value: out, outputs: {}, key: null });

describe("a build on an agent", () => {
  it.live(
    "a restart left running goes on there before its agent is back, and builds here if the cache lacks its output",
    () =>
      Effect.gen(function* () {
        const mac = build("m1", "aarch64-darwin");
        const { cache } = cacheOf(true);

        const { status, jobs } = yield* drive({
          steps: [mac],
          publishes: true,
          agents: () => [],
          adoptedSteps: [{ step: "m1", agent: "m1", build: true }],
          cache,
          result: () => passed(mac.build!.out!),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["m1 (adopted on m1)", "m1"]);
      }),
  );

  it.live(
    "of another system waits for an agent of it that builds, which fetches the run from here, and passes once the binary cache serves its output",
    () =>
      Effect.gen(function* () {
        const mac = build("m1", "aarch64-darwin");
        const { cache, built, published } = cacheOf();

        const { status, jobs, placements } = yield* drive({
          steps: [mac],
          publishes: true,
          agents: () => [builder("m1", "aarch64-darwin", 1, 0)],
          cache,
          work: () => built,
          result: () => passed(mac.build!.out!),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["m1"]);
        // It waits for the agent though its build slot is busy: this host would only send it to the same Mac.
        expect(placements.get("m1")).toMatchObject({
          remote: true,
          offload: false,
          build: mac.build!.drv,
          run: { mirror: "http://calder.test/git/app.git", flake: "", system: "aarch64-darwin" },
        });
        // The agent published it; this host has nothing to publish.
        expect(published).toEqual([]);
      }),
  );

  it.live("of this host's system goes to an agent only while one has a free build slot", () =>
    Effect.gen(function* () {
      const { cache, built } = cacheOf();

      const offloaded = yield* drive({
        steps: [build("check", "x86_64-linux")],
        publishes: true,
        agents: () => [builder("tower", "x86_64-linux", 2, 1)],
        cache,
        work: () => built,
        result: () => passed(build("check", "x86_64-linux").build!.out!),
      });

      expect(offloaded.placements.get("check")).toMatchObject({ remote: true, offload: true });

      const here = yield* drive({
        steps: [build("check", "x86_64-linux")],
        publishes: true,
        agents: () => [builder("tower", "x86_64-linux", 2, 0)],
        result: () => passed(build("check", "x86_64-linux").build!.out!),
      });

      expect(here.status).toBe("passed");
      expect(here.placements.get("check")).toMatchObject({ remote: false });
      expect(here.placements.get("check")?.build).toBeUndefined();
    }),
  );

  it.live("that died there, or whose output the binary cache lacks, builds here", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");
      let attempts = 0;

      const died = yield* drive({
        steps: [mac],
        publishes: true,
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        result: () =>
          attempts++ === 0
            ? { _tag: "Died", message: "on this agent: no builder here has the features kvm" }
            : passed(mac.build!.out!),
      });

      expect(died.status).toBe("passed");
      expect(died.jobs).toEqual(["m1", "m1"]);
      expect(died.placements.get("m1")).toMatchObject({ remote: false });

      const lacking = cacheOf(true);

      const lacks = yield* drive({
        steps: [mac],
        publishes: true,
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        cache: lacking.cache,
        result: () => passed(mac.build!.out!),
      });

      expect(lacks.status).toBe("passed");
      expect(lacks.jobs).toEqual(["m1", "m1"]);
      // Built here, it goes to the cache from here.
      yield* Effect.sleep("20 millis");
      expect(lacking.published).toEqual([mac.build!.out]);
    }),
  );

  it.live("whose agents all left while it waited builds here", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");
      let jobs = 0;

      const { status, placements } = yield* drive({
        steps: [mac],
        publishes: true,
        agents: () => [builder("m1", "aarch64-darwin", 1, 0)],
        // Agents give the waiting build back without starting it (Agents `buildable`).
        placed: () => jobs++ > 0,
        result: () =>
          jobs === 1
            ? { _tag: "Lost", message: "no agent had a free slot" }
            : passed(mac.build!.out!),
      });

      expect(status).toBe("passed");
      expect(placements.get("m1")).toMatchObject({ remote: false });
    }),
  );

  it.live("that failed fails the step, as one here would", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");

      const { status, jobs } = yield* drive({
        steps: [mac],
        publishes: true,
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        result: () => ({
          _tag: "Failed",
          error: null,
          tag: "BuildFailed",
          message: "builder for m1 failed",
          key: mac.build!.drv,
          outputs: {},
        }),
      });

      expect(status).toBe("failed");
      expect(jobs).toEqual(["m1"]);
    }),
  );

  it.live("isn't where no agent takes the run's pool", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");

      const { placements } = yield* drive({
        steps: [mac],
        publishes: true,
        event: { _tag: "PullRequest", number: 7, base: "main", head: "feature", fork: false },
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        result: () => passed(mac.build!.out!),
      });

      expect(placements.get("m1")?.build).toBeUndefined();
    }),
  );

  it.live("hears which agent the build prefers", () =>
    Effect.gen(function* () {
      const { cache, built } = cacheOf();
      const tower = build("tower", "aarch64-linux");

      const { status, prefers } = yield* drive({
        steps: [{ ...tower, build: { ...tower.build!, prefer: "tower" } }],
        agents: () => [builder("tower", "aarch64-linux", 2)],
        cache,
        publishes: true,
        work: () => built,
        value: () => tower.build!.out,
      });

      expect(status).toBe("passed");
      expect(prefers.get("tower")).toEqual(["tower"]);
    }),
  );

  it.live("isn't for a build with a reserve, whose builder Nix picks", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");

      const { placements } = yield* drive({
        steps: [{ ...mac, build: { ...mac.build!, reserve: { agent: "m1", memory: 5 } } }],
        publishes: true,
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        hold: () => Effect.void,
        result: () => passed(mac.build!.out!),
      });

      expect(placements.get("m1")?.build).toBeUndefined();
    }),
  );

  it.live("isn't while this controller can't publish the derivations agents fetch", () =>
    Effect.gen(function* () {
      const mac = build("m1", "aarch64-darwin");

      const { placements } = yield* drive({
        steps: [mac],
        agents: () => [builder("m1", "aarch64-darwin", 1)],
        result: () => passed(mac.build!.out!),
      });

      expect(placements.get("m1")?.build).toBeUndefined();
    }),
  );

  it.live(
    "of another system still waits for agents when all builders are below their disk floor, rather than falling back here",
    () =>
      Effect.gen(function* () {
        const floor = "20.0 GiB free on /nix/store, below the 50.0 GiB floor";
        const mac = build("m1", "aarch64-darwin");
        const { cache, built } = cacheOf();

        const { status, placements } = yield* drive({
          steps: [mac],
          publishes: true,
          agents: () => [
            builder("m1", "aarch64-darwin", 2, 2, ["trusted", "default-branch"], floor),
          ],
          cache,
          work: () => built,
          result: () => passed(mac.build!.out!),
        });

        expect(status).toBe("passed");
        expect(placements.get("m1")).toMatchObject({
          remote: true,
          offload: false,
          build: mac.build!.drv,
        });
      }),
  );

  it.live(
    "of this host's system skips a low-disk builder and offloads to another eligible builder",
    () =>
      Effect.gen(function* () {
        const floor = "20.0 GiB free on /nix/store, below the 50.0 GiB floor";
        const step = build("check", "x86_64-linux");
        const { cache, built } = cacheOf();

        const offloaded = yield* drive({
          steps: [step],
          publishes: true,
          agents: () => [
            builder("dev-hauke-tasks", "x86_64-linux", 2, 2, ["trusted", "default-branch"], floor),
            builder("tower", "x86_64-linux", 2, 2),
          ],
          cache,
          work: () => built,
          result: () => passed(step.build!.out!),
        });

        expect(offloaded.placements.get("check")).toMatchObject({ remote: true, offload: true });

        const allLow = yield* drive({
          steps: [step],
          publishes: true,
          agents: () => [
            builder("dev-hauke-tasks", "x86_64-linux", 2, 2, ["trusted", "default-branch"], floor),
          ],
          result: () => passed(step.build!.out!),
        });

        expect(allLow.placements.get("check")).toMatchObject({ remote: false });
      }),
  );
});
