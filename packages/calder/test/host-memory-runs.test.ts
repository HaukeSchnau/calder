import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { hostname } from "node:os";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import { compatibility, type PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";
import { insertStep } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const GiB = 1024 ** 3;

const app: PlannedStep = {
  ...step,
  name: "app",
  kind: "build",
  needs: [],
  detail: "packages.x86_64-linux.app",
  build: {
    attr: "packages.x86_64-linux.app",
    drv: "/nix/store/00000000000000000000000000000000-app.drv",
    out: "/nix/store/00000000000000000000000000000000-app",
    system: "x86_64-linux",
  },
};

const go: PlannedStep = {
  ...step,
  name: "go",
  kind: "action",
  needs: [],
  detail: "go",
  action: { deploy: false, secrets: [], preview: false },
};

const task = (name: string, systems?: ReadonlyArray<string>): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  detail: name,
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
    ...(systems === undefined ? {} : { systems }),
    preview: false,
    lease: false,
  },
});

/** `app-1`'s jobs of these steps, each of which held `peak`. */
const measured = (peaks: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const [name, peak] of Object.entries(peaks)) {
      yield* insertStep("app-1", name, { started: 1000, finished: 2000 });
      yield* sql`update steps set memory_peak = ${peak} where run_id = 'app-1' and name = ${name}`;
    }
  });

/**
 * Runs `first`'s job until `second`'s started or a second passed, and says whether `second` started
 * beside it. The host has 3 GiB free and holds no more: a job without a peak of its own kind reserves
 * 16 GiB, the jobs' memory over the one task slot.
 */
const beside = (
  steps: ReadonlyArray<PlannedStep>,
  first: string,
  second: string,
  peaks: Record<string, number>,
  agents?: () => ReadonlyArray<AgentUsage>,
) =>
  Effect.gen(function* () {
    const running = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    let together: boolean | undefined;

    const { status } = yield* drive({
      steps,
      seed: measured(peaks),
      jobMemory: 16 * GiB,
      hostMemory: { live: () => ({ free: 3 * GiB, pressure: 0 }) },
      // A build's reserve on its agent is granted at once.
      hold: () => Effect.void,
      ...(agents === undefined ? {} : { agents }),
      work: (name) =>
        name === first
          ? Deferred.succeed(running, undefined).pipe(Effect.andThen(Deferred.await(done)))
          : name === second
            ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
            : Effect.void,
      meanwhile: Effect.gen(function* () {
        yield* Deferred.await(running);
        together =
          (yield* Deferred.await(started).pipe(Effect.timeoutOption("1 second")))._tag === "Some";
        yield* Deferred.succeed(done, undefined);
      }),
    });

    return { status, together };
  });

/** A build that reserves 5.5 GiB on `dev-hauke-tasks`, as fleet's rebuild drill does. */
const drill: PlannedStep = {
  ...app,
  build: { ...app.build!, reserve: { agent: "dev-hauke-tasks", memory: 5.5 * GiB } },
};

/** `dev-hauke-tasks`, connected from `host`. */
const tasksAgent = (host: string): AgentUsage => ({
  name: "dev-hauke-tasks",
  platform: "x86_64-linux",
  slots: 4,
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
  memory: 16 * GiB,
  each: 2 * GiB,
  host,
  live: true,
  free: 0,
  room: 0,
  first: false,
  stale: false,
  refusing: null,
  refusingBuilds: null,
  leftAt: null,
  builds: 0,
  freeBuilds: 0,
});

describe("this host's jobs, which share its memory", () => {
  it.live("an action reserves what its step's last jobs held, not the fallback", () =>
    Effect.gen(function* () {
      const { status, together } = yield* beside([task("hold"), go], "hold", "go", {
        hold: GiB,
        go: GiB,
      });

      expect(status).toBe("passed");
      // 1 GiB beside 1 GiB fits into the 3 GiB free.
      expect(together).toBe(true);
    }),
  );

  it.live("a Nix build reserves the fallback, not its worker's peak, which misses the build", () =>
    Effect.gen(function* () {
      // Its worker held 1 GiB; the build itself ran under nix-daemon, where nothing measured it.
      const { status, together } = yield* beside([app, task("t")], "app", "t", {
        app: GiB,
        t: GiB,
      });

      expect(status).toBe("passed");
      expect(together).toBe(false);
    }),
  );

  it.live("a build that reserves on another host's agent holds none of this host's memory", () =>
    Effect.gen(function* () {
      // Nix sends it to the agent's host, which its reserve holds; the task's 1 GiB fits here beside it.
      const { status, together } = yield* beside([drill, task("t")], "app", "t", { t: GiB }, () => [
        tasksAgent(`not-${hostname()}`),
      ]);

      expect(status).toBe("passed");
      expect(together).toBe(true);
    }),
  );

  it.live("a build that reserves on this host's own agent holds its reserve here too", () =>
    Effect.gen(function* () {
      const { status, together } = yield* beside([drill, task("t")], "app", "t", { t: GiB }, () => [
        tasksAgent(hostname()),
      ]);

      expect(status).toBe("passed");
      // 5.5 GiB of the 3 GiB free leaves no room for the task's 1 GiB.
      expect(together).toBe(false);
    }),
  );

  it.live("a task that holds a deploy lease starts whatever this host's memory", () =>
    Effect.gen(function* () {
      const ship: PlannedStep = { ...task("ship"), task: { ...task("ship").task!, lease: true } };
      // An action, whose slot is not the task's.
      const hold: PlannedStep = { ...go, name: "hold", detail: "hold" };

      const { status, together } = yield* beside([hold, ship], "hold", "ship", {
        hold: 2 * GiB,
        ship: 2 * GiB,
      });

      expect(status).toBe("passed");
      // 2 GiB beside 2 GiB doesn't fit into the 3 GiB free, but a deploy waits for no memory.
      expect(together).toBe(true);
    }),
  );

  it.live(
    "a worker adopted after a restart reserves exactly what it reserved when it started",
    () =>
      Effect.gen(function* () {
        // The adopted build reserved 1 GiB at its launch and never ends here; the build declares nothing
        // now, which would reserve the 16 GiB fallback, and the task's 1 GiB fits only beside the 1 GiB.
        const { status } = yield* drive({
          steps: [app, task("t")],
          adoptedBuild: "app",
          adoptedReserved: GiB,
          seed: measured({ t: GiB }),
          jobMemory: 16 * GiB,
          hostMemory: { live: () => ({ free: 3 * GiB, pressure: 0 }) },
          result: (name) =>
            name === "app"
              ? { _tag: "Passed", value: app.build!.out, outputs: {}, key: null }
              : undefined,
        });

        expect(status).toBe("passed");
      }),
  );

  it.live(
    "an idle agent that admits by its host's memory takes a task larger than its room, once",
    () =>
      Effect.gen(function* () {
        // The tower, idle: 2 GiB free beyond its headroom, a reach of 5.6 GiB, an 8 GiB task.
        const tower: AgentUsage = {
          name: "tower",
          platform: "aarch64-linux",
          slots: 3,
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
          memory: 5.5625 * GiB,
          each: 2.5 * GiB,
          host: null,
          live: true,
          free: 3,
          room: 2 * GiB,
          first: true,
          stale: false,
          refusing: null,
          refusingBuilds: null,
          leftAt: null,
          builds: 0,
          freeBuilds: 0,
        };

        const { status, placements } = yield* drive({
          steps: [task("static", ["aarch64-linux"])],
          seed: measured({ static: 8 * GiB }),
          agents: () => [tower],
        });

        expect(status).toBe("passed");
        expect(placements.get("static")).toMatchObject({ remote: true });
      }),
  );
});
