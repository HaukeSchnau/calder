// Tasks that may run on agents of another Linux system than the controller's (PlannedStep `systems`).
import { describe, expect, it } from "@effect/vitest";
import { Action, cmd, Flake, Nix, Task } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schedule from "effect/Schedule";
import { vi } from "vite-plus/test";
import type { AgentUsage } from "#/controller/Agents.ts";
import * as Rows from "#/controller/Rows.ts";
import { RunsCore } from "#/controller/Runs.ts";
import type * as Slots from "#/controller/Slots.ts";
import { portable } from "#/worker/Resolve.ts";
import { compatibility, type PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";
import { insertStep } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

// The test controller is x86_64-linux.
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

/** Waits for an agent here first, unlike a push to main's step, which joins the agents' own queue at once. */
const branchPush = { _tag: "Push", branch: "topic" } as const;

const agent = (
  name: string,
  platform: string,
  slots: number,
  portableOnly = false,
  pools: AgentUsage["pools"] = ["trusted", "default-branch"],
): AgentUsage => ({
  name,
  platform,
  slots,
  running: 0,
  connected: true,
  graced: false,
  switching: false,
  build: "b",
  compatibility,
  current: true,
  evaluator: false,
  evaluates: false,
  portableOnly,
  pools,
  deploys: null,
  free: slots,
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

const until = (done: () => boolean) =>
  Effect.suspend(() => (done() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry(Schedule.spaced("5 millis")),
    Effect.timeout("3 seconds"),
    Effect.orDie,
  );

describe("a task that may run on another Linux system", () => {
  it("interpolates actions' and tasks' values, never a build's store path", () => {
    const shell = Flake.make({ devShells: ["ci"] }).devShells.ci;

    const url = Action.make("preview-url", {}, function* () {
      return "https://pr-1.example.org";
    });

    const build = Nix.build(Flake.attr("packages.x86_64-linux.app"), { name: "app" });
    const def = (step: ReturnType<typeof Task.make>) => step.def as Parameters<typeof portable>[0];

    expect(portable(def(Task.make("e2e", { shell, run: cmd`e2e ${url}` })), false)).toBe(true);
    expect(portable(def(Task.make("smoke", { shell, run: cmd`smoke ${build}` })), false)).toBe(
      false,
    );
  });

  it.live("goes to a free agent of that system, and one that may not stays here", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [task("test", ["aarch64-linux"]), task("lint")],
        agents: () => [agent("m1-linux", "aarch64-linux", 2)],
      });

      expect(status).toBe("passed");
      expect(placements.get("test")).toEqual({
        remote: true,
        offload: true,
        systems: ["aarch64-linux"],
      });
      expect(placements.get("lint")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );

  it.live("leaves an agent's slot to the agent that takes it, and takes this host's here", () =>
    Effect.gen(function* () {
      const { status, workspaces, stateDir } = yield* drive({
        steps: [task("test", ["aarch64-linux"]), task("lint")],
        agents: () => [agent("m1-linux", "aarch64-linux", 2)],
      });

      expect(status).toBe("passed");
      expect(workspaces.get("test")).toEqual({ workspace: null, workspaces: "default-branch/app" });
      expect(workspaces.get("lint")).toEqual({
        workspace: `${stateDir}/workspaces/default-branch/app/slot-0`,
        workspaces: undefined,
      });
    }),
  );

  it.live("that runs on agents only waits for one while this host has a free slot", () =>
    Effect.gen(function* () {
      // Task `offload: "always"`, as Expo.playInternal's, whose Android SDK only an agent's host has.
      const play = task("play");

      const { status, placements } = yield* drive({
        steps: [{ ...play, task: { ...play.task!, agentsOnly: true } }],
      });

      expect(status).toBe("passed");
      expect(placements.get("play")).toEqual({ remote: true, offload: false, systems: [] });
    }),
  );

  it.live("that waits for an agent keeps no other job from asking for one, however many wait", () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 80 }, (_, i) => `task-${i}`);
      const ran = new Set<string>();

      const { status } = yield* drive({
        steps: names.map((name) => {
          const step = task(name);

          return { ...step, task: { ...step.task!, agentsOnly: true } };
        }),
        // None ends before all of them reached the agents, which decide what they take.
        work: (name) =>
          Effect.sync(() => ran.add(name)).pipe(
            Effect.andThen(until(() => ran.size === names.length)),
          ),
      });

      expect(status).toBe("passed");
    }),
  );

  it.live("that waits for this host's slot goes to an agent once one has a free slot", () =>
    Effect.gen(function* () {
      // The controller has one task slot. Whichever task takes it frees the agent once the other queued
      // for that slot, and waits for the other, which would never run if it kept waiting for the slot.
      let free = false;
      const ran = new Set<string>();

      const { status, placements } = yield* drive({
        steps: [task("a", ["aarch64-linux"]), task("b", ["aarch64-linux"])],
        agents: () => (free ? [agent("tower", "aarch64-linux", 1)] : []),
        work: (name) =>
          Effect.gen(function* () {
            ran.add(name);

            if (ran.size === 1) {
              yield* Effect.sleep("200 millis");
              free = true;
            }

            yield* until(() => ran.size === 2);
          }),
      });

      expect(status).toBe("passed");
      expect([...placements.values()].map((p) => p.remote).toSorted()).toEqual([false, true]);
    }),
  );

  it.live("that the agent refused when it was offloaded goes to the agent once it frees up", () =>
    Effect.gen(function* () {
      // All three start at once and see the agent's one free slot, so each is offloaded, and the agent
      // takes only the first. The two it refused wait for it, not for the controller's one task slot, and
      // go to it one by one as it frees up.
      let busy = 0;
      let refused = 0;
      let asked = 0;
      const agentJobs = new Set<string>();
      const ran = new Set<string>();

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [
          task("a", ["aarch64-linux"]),
          task("b", ["aarch64-linux"]),
          task("c", ["aarch64-linux"]),
        ],
        agents: () => [{ ...agent("m1-linux", "aarch64-linux", 1), running: busy, free: 1 - busy }],
        // The agent decides once all three reached it, as Agents assigns a job only after the controller
        // placed it, by which time it had placed the other two.
        takes: (name) =>
          Effect.sync(() => asked++).pipe(
            Effect.andThen(until(() => asked >= 3)),
            Effect.andThen(
              Effect.sync(() => {
                if (busy > 0) {
                  refused++;

                  return false;
                }

                busy++;
                agentJobs.add(name);

                return true;
              }),
            ),
          ),
        work: (name) =>
          Effect.gen(function* () {
            ran.add(name);

            if (agentJobs.has(name)) {
              yield* Effect.sleep("100 millis");
              busy--;
            } else {
              yield* until(() => ran.size === 3);
            }
          }),
      });

      expect(status).toBe("passed");
      expect(refused).toBe(2);
      expect([...placements.values()].map((p) => p.remote)).toEqual([true, true, true]);
    }),
  );

  it.live("waits for a busy agent that could take it, not for this host's free slot", () =>
    Effect.gen(function* () {
      // `lint` takes the controller's one task slot and frees it at once; the agent frees up later.
      let busy = true;

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"]), task("lint")],
        agents: () => [
          { ...agent("m1-linux", "aarch64-linux", 1), running: busy ? 1 : 0, free: busy ? 0 : 1 },
        ],
        meanwhile: Effect.sleep("300 millis").pipe(
          Effect.andThen(Effect.sync(() => (busy = false))),
        ),
      });

      expect(status).toBe("passed");
      expect(placements.get("test")).toEqual({
        remote: true,
        offload: true,
        systems: ["aarch64-linux"],
      });
      expect(placements.get("lint")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );

  it.live("waits however long for an agent that has no room for it, and says so", () =>
    Effect.gen(function* () {
      let later = 0;
      const said = new Set<string>();
      const real = Date.now.bind(Date);
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + later);

      const look = Rows.loadStep("app-2", "test").pipe(
        Effect.orDie,
        Effect.map((row) => said.add(row?.waiting ?? "nothing")),
      );

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"])],
        // 24 Dec: 6 s on dev-hauke, and three of five such steps ran into their tests' timeouts on srv-2.
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertStep("app-1", "test", { started: 1000, finished: 7000 });
          yield* sql`update steps set memory_peak = ${2 ** 30} where run_id = 'app-1'`;
        }),
        // A slot is free, but its host's memory isn't.
        agents: () => [
          { ...agent("other", "aarch64-linux", 1), memory: 8 * 2 ** 30, live: true, room: 0 },
        ],
        meanwhile: Effect.sleep("200 millis").pipe(
          Effect.andThen(look),
          Effect.andThen(Effect.sync(() => (later = 21 * 60_000))),
        ),
      }).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())));

      expect(status).toBe("passed");
      expect([...said]).toEqual([
        "a task slot: none for it while an agent of aarch64-linux may take it, once it has a free slot and room for its 1.0 GiB",
      ]);
      // In the agents' own queue, which keeps an agent's room free for its oldest job.
      expect(placements.get("test")).toMatchObject({ remote: true, offload: false });
    }),
  );

  it.live("of a push to the default branch waits in the agents' own queue at once, and first", () =>
    Effect.gen(function* () {
      let gone = false;

      const { status, placements, ranks } = yield* drive({
        steps: [task("test", ["aarch64-linux"])],
        agents: () => (gone ? [] : [{ ...agent("other", "aarch64-linux", 1), free: 0 }]),
        // It leaves while the job waits in its queue, so the job comes back here.
        placed: (_step, job) => !job.run.mirror.startsWith("http"),
        result: (_step, job) => {
          if (!job.run.mirror.startsWith("http")) return undefined;
          gone = true;

          return { _tag: "Lost", message: "no agent had a free slot" };
        },
      });

      expect(status).toBe("passed");
      expect(ranks.map((r) => r.main)).toEqual([true, true]);
      expect(placements.get("test")?.remote).toBe(false);
    }),
  );

  it.live("of a release check waits there at once too, and before a push's other steps", () =>
    Effect.gen(function* () {
      const { status, placements, ranks } = yield* drive({
        event: { _tag: "Check", ref: "calder/check/release", base: "main" },
        steps: [task("test", ["aarch64-linux"])],
        agents: () => [{ ...agent("other", "aarch64-linux", 1, false, ["pr"]), free: 0 }],
      });

      expect(status).toBe("passed");
      expect(ranks.map((r) => [r.main, r.release?.()])).toEqual([[false, true]]);
      expect(placements.get("test")).toMatchObject({ remote: true, offload: false });
    }),
  );

  it.live.each([
    branchPush,
    { _tag: "Schedule", cron: "0 3 * * *" },
    { _tag: "Check", ref: "calder/check/other", base: "main" },
    { _tag: "Check", ref: "calder/check/release", base: "main", background: true },
  ] as const)("of no other run goes first ($_tag)", (event) =>
    Effect.gen(function* () {
      const agents = () => [agent("other", "aarch64-linux", 1, false, ["pr", "default-branch"])];

      const { ranks } = yield* drive({
        event,
        steps: [task("test", ["aarch64-linux"])],
        agents,
      });

      expect(ranks).toMatchObject([{ step: "test", main: false }]);
      expect(ranks[0]?.release?.()).toBe(false);
    }),
  );

  it.live("counts as its merge queue's once the queue comes to wait for its run", () =>
    Effect.gen(function* () {
      let head: (() => boolean) | undefined;
      let counted = false;

      const { status } = yield* drive({
        event: { _tag: "PullRequest", number: 7, base: "main", head: "feature", fork: false },
        steps: [task("test", ["aarch64-linux"])],
        agents: () => [agent("other", "aarch64-linux", 1, false, ["pr"])],
        ranked: (rank) => (head = rank.head),
        // Its job hasn't ended when `calder merge` comes, nor when the request leaves the queue again.
        work: () => until(() => counted && head?.() === false),
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* until(() => head !== undefined);
          expect(head?.()).toBe(false);
          yield* sql`insert into merges (project, pr, base, status, requested_at) values ('app', 7, 'main', 'waiting', 1)`;
          yield* until(() => head?.() === true);
          counted = true;
          yield* sql`update merges set status = 'closed' where pr = 7`;
        }).pipe(Effect.orDie),
      });

      expect(status).toBe("passed");
    }),
  );

  it.live("counts those 20 minutes from before a restart of the controller", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [task("quick-checks", ["aarch64-linux"])],
        // 24 Dec, 17:54: a restart began the wait of 50 steps anew.
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertStep("app-1", "quick-checks", { started: 1000, finished: 7000 });
          yield* sql.unsafe(`create trigger queued_before after insert on steps when new.run_id = 'app-2' begin
            update steps set status = 'queued', queued_at = ${Date.now() - 21 * 60_000}
            where run_id = new.run_id and name = new.name; end`);
        }),
        agents: () => [{ ...agent("other", "aarch64-linux", 1), free: 0 }],
      });

      expect(status).toBe("passed");
      // In the agents' own queue at once.
      expect(placements.get("quick-checks")).toMatchObject({ remote: true, offload: false });
    }),
  );

  it.live("that waits in the agents' queue comes back once both agents are gone", () =>
    Effect.gen(function* () {
      const real = Date.now.bind(Date);
      let later = 0;
      let gone = false;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + later);

      const remote = (job: { readonly run: { readonly mirror: string } }) =>
        job.run.mirror.startsWith("http");

      const { status, placements, jobs } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"])],
        seed: insertStep("app-1", "test", { started: 1000, finished: 7000 }),
        agents: () =>
          gone
            ? []
            : ["one", "two"].map((name) => ({ ...agent(name, "aarch64-linux", 1), free: 0 })),
        meanwhile: Effect.sleep("200 millis").pipe(
          Effect.andThen(Effect.sync(() => (later = 21 * 60_000))),
        ),
        // They leave while the job waits in their queue, so nothing takes it (Agents `withdraw`).
        placed: (_step, job) => !remote(job),
        result: (_step, job) => {
          if (!remote(job)) return undefined;
          gone = true;

          return { _tag: "Lost", message: "no agent had a free slot" };
        },
      }).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())));

      expect(status).toBe("passed");
      expect(jobs).toEqual(["test", "test"]);
      expect(placements.get("test")?.remote).toBe(false);
    }),
  );

  it.live("takes this host's slot once the agent that could take it is gone", () =>
    Effect.gen(function* () {
      let gone = false;

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"])],
        agents: () =>
          gone ? [] : [{ ...agent("m1-linux", "aarch64-linux", 1), running: 1, free: 0 }],
        meanwhile: Effect.sleep("200 millis").pipe(
          Effect.andThen(Effect.sync(() => (gone = true))),
        ),
      });

      expect(status).toBe("passed");
      expect(placements.get("test")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );

  const lost = { _tag: "Lost", message: "the agent lost the worker" } as const;

  it.live("that an agent lost as it restarted waits for it, though this host has a slot free", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { status, jobs, placements } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"])],
        // Gone for a second as its worker is lost.
        agents: () => [
          tries === 0
            ? agent("m1-linux", "aarch64-linux", 1)
            : { ...agent("m1-linux", "aarch64-linux", 1), connected: false, graced: true, free: 0 },
        ],
        result: () => (tries++ === 0 ? lost : undefined),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["test", "test"]);
      expect(placements.get("test")).toMatchObject({ remote: true, systems: ["aarch64-linux"] });
    }),
  );

  it.live("that is critical runs here at once after an agent lost it", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [{ ...task("smoke", ["aarch64-linux"]), critical: true }],
        agents: () => [
          { ...agent("m1-linux", "aarch64-linux", 1), running: tries, free: tries === 0 ? 1 : 0 },
        ],
        result: () => (tries++ === 0 ? lost : undefined),
      });

      expect(status).toBe("passed");
      expect(placements.get("smoke")?.remote).toBe(false);
    }),
  );

  it.live("that agents lost twice may run its last attempt here at once", () =>
    Effect.gen(function* () {
      const remote: Array<boolean> = [];

      const { status, placements, lines } = yield* drive({
        event: branchPush,
        steps: [task("test", ["aarch64-linux"])],
        agents: () => [{ ...agent("m1-linux", "aarch64-linux", 1), running: 1, free: 0 }],
        meanwhile: Effect.void,
        result: (_step, job) => {
          remote.push(job.run.mirror.startsWith("http"));

          return remote.length < 3 ? lost : undefined;
        },
        seed: insertStep("app-1", "test", { started: 1000, finished: 7000 }),
        resume: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update steps set queued_at = ${Date.now() - 21 * 60_000}, status = 'queued' where run_id = 'app-2'`;
        }),
      });

      expect(status).toBe("passed");
      expect(remote).toEqual([true, true, false]);
      expect(lines.filter((l) => l.startsWith("running on"))).toEqual([
        "running on test, the controller's host",
      ]);
      expect(placements.get("test")?.remote).toBe(false);
    }),
  );

  describe("and usually takes long", () => {
    const usual = insertStep("app-1", "test", { started: 60_000, finished: 11 * 60_000 });

    const left = (minutes: number) => ({
      ...agent("m1-linux", "aarch64-linux", 1),
      connected: false,
      leftAt: Date.now() - minutes * 60_000,
      free: 0,
    });

    it.live("waits for an agent that left up to half an hour ago, also a critical one", () =>
      Effect.gen(function* () {
        const { placements, lines } = yield* drive({
          event: branchPush,
          steps: [{ ...task("test", ["aarch64-linux"]), critical: true }],
          seed: usual,
          agents: () => [left(20)],
        });

        expect(placements.get("test")).toMatchObject({ remote: true, systems: ["aarch64-linux"] });
        expect(lines.filter((l) => l.includes("may take much longer"))).toEqual([]);
      }),
    );

    it.live("runs here once none was around for that long, and says so", () =>
      Effect.gen(function* () {
        const { status, placements, lines } = yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          agents: () => [left(31)],
        });

        expect(status).toBe("passed");
        expect(placements.get("test")?.remote).toBe(false);
        expect(lines.filter((l) => l.includes("may take much longer"))).toEqual([
          expect.stringContaining("than its usual 10 minutes"),
        ]);
      }),
    );

    it.live("waits for agents to connect again after the controller restarted", () =>
      Effect.gen(function* () {
        const started = Date.now();

        const { status, placements } = yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          agents: () => (Date.now() - started > 300 ? [agent("m1-linux", "aarch64-linux", 1)] : []),
          refuseAfterStart: "1 minute",
        });

        expect(status).toBe("passed");
        expect(placements.get("test")).toMatchObject({ remote: true, systems: ["aarch64-linux"] });
      }),
    );

    it.live("doesn't wait for an agent whose host admits no jobs", () =>
      Effect.gen(function* () {
        const { status, placements } = yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          agents: () => [
            { ...agent("m1-linux", "aarch64-linux", 1), free: 0, refusing: "its disk is full" },
          ],
        });

        expect(status).toBe("passed");
        expect(placements.get("test")?.remote).toBe(false);
      }),
    );

    it.live.each([
      { how: "died on an agent", here: false },
      { how: "exited here", here: true },
    ])("runs again on an agent after its worker $how", ({ here }) =>
      Effect.gen(function* () {
        const remote: Array<boolean> = [];

        const { status } = yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          // Busy by the time it runs again, so only the wait for it keeps the task off this host.
          agents: () =>
            remote.length === 0
              ? here
                ? []
                : [agent("m1-linux", "aarch64-linux", 1)]
              : [{ ...agent("m1-linux", "aarch64-linux", 1), running: 1, free: 0 }],
          result: (_step, job) => {
            remote.push(job.run.mirror.startsWith("http"));

            return remote.length === 1
              ? { _tag: "Died", message: "the worker exited", ...(here ? { exited: true } : {}) }
              : undefined;
          },
        });

        expect(status).toBe("passed");
        expect(remote).toEqual([!here, true]);
      }),
    );

    // A host in trouble can cause both.
    it.live("runs a third time when an agent loses the retry of one whose worker died", () =>
      Effect.gen(function* () {
        const results = [{ _tag: "Died", message: "the worker ran out of memory" }, lost] as const;
        let tries = 0;

        const { status, jobs, steps } = yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          agents: () => [agent("m1-linux", "aarch64-linux", 1)],
          result: () => results[tries++],
        });

        expect(status).toBe("passed");
        expect(jobs).toHaveLength(3);
        expect(steps.get("test")).toMatchObject({ attempts: 3 });
      }),
    );

    it.live("is a part of a split task only when the part itself takes long", () =>
      Effect.gen(function* () {
        const split = task("test", ["aarch64-linux"]);

        const { status, placements } = yield* drive({
          event: branchPush,
          steps: [{ ...split, task: { ...split.task!, shards: 2 } }],
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* usual;

            for (const shard of [1, 2])
              yield* sql`insert into executions (project, measure, name, id, finished_at, value)
                values ('app', 'shard', 'test', ${`app-1/${shard}`}, 5, 60000)`;
          }),
          agents: () => [left(20)],
        });

        expect(status).toBe("passed");
        expect(placements.get("test")?.remote).toBe(false);
      }),
    );

    it.live("stays off this host in its last attempt too", () =>
      Effect.gen(function* () {
        const remote: Array<boolean> = [];

        yield* drive({
          event: branchPush,
          steps: [task("test", ["aarch64-linux"])],
          seed: usual,
          agents: () => [{ ...agent("m1-linux", "aarch64-linux", 1), running: 1, free: 0 }],
          result: (_step, job) => {
            remote.push(job.run.mirror.startsWith("http"));

            return remote.length < 3 ? lost : undefined;
          },
        });

        expect(remote).toEqual([true, true, true]);
      }),
    );
  });

  it.live("of this system alone doesn't wait for a busy agent of it", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [task("lint")],
        agents: () => [{ ...agent("other", "x86_64-linux", 1), running: 1, free: 0 }],
      });

      expect(status).toBe("passed");
      expect(placements.get("lint")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );

  it.live(
    "goes to an agent that takes only other systems' tasks, which gets none of this system's",
    () =>
      Effect.gen(function* () {
        const { status, placements } = yield* drive({
          steps: [task("test", ["aarch64-linux"]), task("lint")],
          agents: () => [
            agent("dev-hauke-tasks", "x86_64-linux", 2, true),
            agent("m1-linux", "aarch64-linux", 2, true),
          ],
        });

        expect(status).toBe("passed");
        expect(placements.get("test")).toEqual({
          remote: true,
          offload: true,
          systems: ["aarch64-linux"],
        });
        expect(placements.get("lint")).toEqual({ remote: false, offload: false, systems: [] });
      }),
  );

  it.live(
    "of a pull request runs here, unless an agent runs pull requests' jobs in its host's sandbox",
    () =>
      Effect.gen(function* () {
        const plain = yield* drive({
          steps: [task("test", ["aarch64-linux"])],
          agents: () => [agent("m1-linux", "aarch64-linux", 2)],
          event: pullRequest,
        });

        expect(plain.status).toBe("passed");
        expect(plain.placements.get("test")).toEqual({
          remote: false,
          offload: false,
          systems: [],
        });

        const sandboxing = yield* drive({
          steps: [task("test", ["aarch64-linux"])],
          agents: () => [
            agent("m1-linux", "aarch64-linux", 2),
            agent("tower", "aarch64-linux", 2, false, units),
          ],
          event: pullRequest,
        });

        expect(sandboxing.status).toBe("passed");
        expect(sandboxing.placements.get("test")).toEqual({
          remote: true,
          offload: true,
          systems: ["aarch64-linux"],
        });
        expect(sandboxing.pools.get("test")).toBe("pr");
      }),
  );
});

const pullRequest = {
  _tag: "PullRequest",
  number: 7,
  base: "main",
  head: "feature",
  fork: false,
} as const;

/** The pools of an agent that starts each job in its host's unit of the job's pool (`calder agent --units`). */
const units: AgentUsage["pools"] = ["pr", "fork", "trusted", "default-branch"];

describe("a pull request's task", () => {
  it.live(
    "that waits for this host's slot goes to a sandboxing agent once it has a free slot, and wakes its host meanwhile",
    () =>
      Effect.gen(function* () {
        let free = false;
        const ran = new Set<string>();

        const { status, placements, roused } = yield* drive({
          steps: [task("a", ["aarch64-linux"]), task("b", ["aarch64-linux"])],
          agents: () => (free ? [agent("tower", "aarch64-linux", 1, false, units)] : []),
          event: pullRequest,
          work: (name) =>
            Effect.gen(function* () {
              ran.add(name);

              if (ran.size === 1) {
                yield* Effect.sleep("200 millis");
                free = true;
              }

              yield* until(() => ran.size === 2);
            }),
        });

        expect(status).toBe("passed");
        expect([...placements.values()].map((p) => p.remote).toSorted()).toEqual([false, true]);
        // Before the agent came, the waiting task asked for a host of either system it may run on.
        expect(new Set(roused)).toEqual(new Set(["x86_64-linux", "aarch64-linux"]));
      }),
  );

  it.live("doesn't wake an agent's host right after the controller started", () =>
    Effect.gen(function* () {
      const ran = new Set<string>();

      const { status, roused } = yield* drive({
        steps: [task("a", ["aarch64-linux"]), task("b", ["aarch64-linux"])],
        rouseAfterStart: "1 minute",
        event: pullRequest,
        work: (name) =>
          Effect.gen(function* () {
            ran.add(name);

            if (ran.size === 1) yield* Effect.sleep("100 millis");
          }),
      });

      expect(status).toBe("passed");
      expect(roused).toEqual([]);
    }),
  );

  it.live("of another platform waits for an agent of it to connect again after a restart", () =>
    Effect.gen(function* () {
      const pinned = task("android");
      const started = Date.now();

      const { status, steps } = yield* drive({
        steps: [{ ...pinned, task: { ...pinned.task!, platform: "aarch64-linux" } }],
        // The controller drives its runs before its agents had a chance to connect again.
        agents: () =>
          Date.now() - started > 300 ? [agent("tower", "aarch64-linux", 2, false, units)] : [],
        refuseAfterStart: "1 minute",
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(steps.get("android")).toMatchObject({ status: "passed" });
    }),
  );

  it.live("that gets its preview's secrets stays here", () =>
    Effect.gen(function* () {
      const preview = task("preview", ["aarch64-linux"]);

      const { status, placements, pools } = yield* drive({
        steps: [{ ...preview, task: { ...preview.task!, preview: true } }],
        agents: () => [
          agent("tower", "aarch64-linux", 2, false, units),
          agent("tower-x86", "x86_64-linux", 2, false, units),
        ],
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(placements.get("preview")).toEqual({ remote: false, offload: false, systems: [] });
      expect(pools.get("preview")).toBe("trusted");
    }),
  );

  it.live(
    "of another platform is refused when the only agent of it that sandboxes pull requests is of another version",
    () =>
      Effect.gen(function* () {
        const pinned = task("android");

        const { steps } = yield* drive({
          steps: [{ ...pinned, task: { ...pinned.task!, platform: "aarch64-linux" } }],
          agents: () => [
            { ...agent("tower", "aarch64-linux", 2, false, units), current: false, free: 0 },
          ],
          event: pullRequest,
        });

        expect(steps.get("android")).toMatchObject({ status: "died" });
      }),
  );

  it.live(
    "of another platform is refused when only a portable-only agent of it sandboxes pull requests",
    () =>
      Effect.gen(function* () {
        const pinned = task("android");

        const { steps } = yield* drive({
          steps: [{ ...pinned, task: { ...pinned.task!, platform: "aarch64-linux" } }],
          agents: () => [agent("dev-hauke-tasks", "aarch64-linux", 2, true, units)],
          event: pullRequest,
        });

        expect(steps.get("android")).toMatchObject({
          status: "died",
          error: {
            message:
              "aarch64-linux steps of pull requests need an agent that sandboxes them, and none of aarch64-linux does",
          },
        });
      }),
  );

  it.live(
    "that gets its preview's secrets and needs another platform is refused, though an agent sandboxes pull requests there",
    () =>
      Effect.gen(function* () {
        const preview = task("preview");

        const { steps } = yield* drive({
          steps: [
            { ...preview, task: { ...preview.task!, preview: true, platform: "aarch64-linux" } },
          ],
          agents: () => [agent("tower", "aarch64-linux", 2, false, units)],
          event: pullRequest,
        });

        expect(steps.get("preview")).toMatchObject({
          status: "died",
          error: {
            message:
              "a preview task gets secrets, which stay on x86_64-linux, so it can't run on aarch64-linux",
          },
        });
      }),
  );
});

describe("a setup whose tasks may run on another Linux system", () => {
  const install: PlannedStep = {
    ...step,
    name: "install",
    kind: "setup",
    needs: [],
    target: false,
    detail: "pnpm install",
    setup: { deps: "deps", platform: null, systems: ["aarch64-linux"] },
  };

  const value = (name: string) => (name === "install" ? { fresh: true } : null);

  it.live.each(["install", "lint"])(
    "goes as a release check's while one waits for it, like a task of the same key (%s)",
    (shared) =>
      Effect.gen(function* () {
        const steps =
          shared === "install"
            ? [install, { ...task("test", ["aarch64-linux"]), needs: ["install"] }]
            : [task("lint", ["aarch64-linux"])];

        const seen: Array<boolean | undefined> = [];
        let rank: Partial<Slots.Rank> | undefined;

        const { jobs } = yield* drive({
          event: { _tag: "PullRequest", number: 7, base: "main", head: "f", fork: false },
          steps,
          agents: () => [{ ...agent("other", "aarch64-linux", 1, false, ["pr"]), free: 0 }],
          queues: true,
          placed: () => false,
          ranked: (r) => (rank = r),
          meanwhile: Effect.gen(function* () {
            const core = yield* RunsCore;
            const sql = yield* SqlClient.SqlClient;

            const waits = Rows.loadStep("app-2", shared).pipe(
              Effect.map((row) => (row?.waiting ?? "").startsWith("a task slot")),
              Effect.repeat({ until: (w) => w, schedule: Schedule.spaced("10 millis") }),
            );

            // It has 20 minutes to wait here before it joins the agents' queue.
            yield* waits;
            expect(rank).toBeUndefined();

            yield* sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status, created_at, started_at, trace_id, span_id, fork)
              values ('app-3', 'app', 3, ${JSON.stringify({ _tag: "Check", ref: "calder/check/release", base: "main" })}, 'c', 'calder/check/release', 't', 'h', 3, 'pr', 'running', 3, 3, 't', 's', 0)`;
            yield* sql`insert into run_plans (run_id, plan) values ('app-3', ${JSON.stringify({ version: 1, app: null, trust: "pr", reuse: "all", schedules: [], steps })})`;
            yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
              select 'app-3', name, kind, 'pending', spec, position, span_id from steps where run_id = 'app-2'`;

            for (const { name } of steps) yield* Effect.forkChild(core.step("app-3", name));

            yield* until(() => rank !== undefined);
            seen.push(rank?.release?.());
            yield* core.cancel("app-3", "cancelled from the UI");
            yield* until(() => rank?.release?.() === false);
            seen.push(rank?.release?.());
            yield* core.cancel("app-2", "cancelled from the UI");
          }).pipe(Effect.orDie),
        });

        // The release check started none of its own.
        expect([jobs.length <= 1, seen]).toEqual([true, [true, false]]);
      }),
  );

  it.live("goes to a free agent of that system, and its tasks prefer that agent", () =>
    Effect.gen(function* () {
      const { status, placements, prefers } = yield* drive({
        steps: [install, { ...task("test", ["aarch64-linux"]), needs: ["install"] }],
        agents: () => [agent("m1-linux", "aarch64-linux", 2, true)],
        value,
      });

      expect(status).toBe("passed");
      expect(placements.get("install")).toEqual({
        remote: true,
        offload: true,
        systems: ["aarch64-linux"],
      });
      expect(prefers.get("test")).toEqual(["agent"]);
    }),
  );

  it.live("runs once more here after it failed on an agent, also one it waited for", () =>
    Effect.gen(function* () {
      const real = Date.now.bind(Date);
      let later = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + later);

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [install, { ...task("test"), needs: ["install"] }],
        seed: insertStep("app-1", "install", { started: 1000, finished: 121_000 }),
        agents: () => [{ ...agent("m1-linux", "aarch64-linux", 1, true), free: 0 }],
        meanwhile: Effect.sleep("200 millis").pipe(
          Effect.andThen(Effect.sync(() => (later = 21 * 60_000))),
        ),
        value,
        result: (name, job) =>
          name === "install" && job.run.mirror.startsWith("http")
            ? { _tag: "Failed", error: null, tag: "TaskFailed", message: "exit code 1", key: null }
            : undefined,
      }).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())));

      expect(status).toBe("passed");
      expect(placements.get("install")?.remote).toBe(false);
    }),
  );

  it.live("stops waiting for a busy agent once another run's critical step waits for it", () =>
    Effect.gen(function* () {
      // `app-3`, a run of the same commit, joins `app-2`'s install from a step on its preview's critical path.
      const joined = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const steps = [
          { ...install, critical: true },
          { ...task("preview"), needs: ["install"], critical: true },
        ];

        yield* sql`insert into runs (id, project, number, event, sha, branch, pr, commit_title, author, commit_time, trust,
            status, created_at, started_at, trace_id, span_id, fork, reuse, app, shells)
          select 'app-3', project, 3, event, sha, branch, pr, commit_title, author, commit_time, trust, status, 3, 3,
            trace_id, span_id, fork, reuse, app, shells from runs where id = 'app-2'`;
        yield* sql`insert into run_plans (run_id, plan, provenance)
          select 'app-3', json_set(plan, '$.steps', json(${JSON.stringify(steps)})), provenance from run_plans
          where run_id = 'app-2'`;

        for (const [position, s] of steps.entries()) {
          yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
            values ('app-3', ${s.name}, ${s.kind}, 'pending', ${JSON.stringify(s)}, ${position}, 's')`;
        }

        const core = yield* RunsCore;
        // Runs them to their end: the fibers `meanwhile` forks end with it.
        yield* Effect.forEach(steps, (s) => core.step("app-3", s.name), {
          concurrency: "unbounded",
        });
      }).pipe(Effect.orDie);

      const held = Effect.gen(function* () {
        const row = yield* Rows.loadStep("app-2", "install").pipe(Effect.orDie);

        return row?.waiting?.startsWith("a task slot: none for it while an agent") === true;
      });

      const { status, placements } = yield* drive({
        event: branchPush,
        steps: [install, { ...task("test"), needs: ["install"] }],
        agents: () => [{ ...agent("m1-linux", "aarch64-linux", 1), running: 1, free: 0 }],
        value,
        meanwhile: held.pipe(
          Effect.repeat({ until: (h) => h, schedule: Schedule.spaced("5 millis") }),
          Effect.timeout("3 seconds"),
          Effect.orDie,
          Effect.andThen(joined),
        ),
      });

      expect(status).toBe("passed");
      expect(placements.get("install")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );

  it.live("of an older plan, without systems, stays here", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [
          { ...install, setup: { deps: "deps", platform: null } },
          { ...task("test", ["aarch64-linux"]), needs: ["install"] },
        ],
        agents: () => [agent("m1-linux", "aarch64-linux", 2, true)],
        value,
      });

      expect(status).toBe("passed");
      expect(placements.get("install")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );
});

describe("a task larger than this host's jobs may hold", () => {
  const GiB = 1024 ** 3;

  // srv-2's jobs hold 5.5 GiB, the tower's 4.5 GiB and dev-hauke's 7.5 GiB; t3code's `static` peaks above
  // srv-2's and the tower's.
  const sized = (name: string, memory: number, free: number, portableOnly = false) => ({
    ...agent(name, "aarch64-linux", 2, portableOnly, units),
    memory,
    free,
    room: free === 0 ? 0 : memory,
  });

  /** `app-1`, the run before `app-2`, whose `static` held 6.1 GiB and `lint` 1 GiB. */
  const measured = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const [name, peak] of [
      ["static", 6.1 * GiB],
      ["lint", 1 * GiB],
    ] as const) {
      yield* insertStep("app-1", name, { started: 1000, finished: 2000 });
      yield* sql`update steps set memory_peak = ${Math.round(peak)} where run_id = 'app-1' and name = ${name}`;
    }
  });

  it.live(
    "waits for an agent that holds the whole of it, not a free smaller one or this host's slot",
    () =>
      Effect.gen(function* () {
        const { status, placements } = yield* drive({
          steps: [task("static", ["aarch64-linux"]), task("lint", ["aarch64-linux"])],
          seed: measured,
          jobMemory: 5.5 * GiB,
          agents: () => [
            sized("tower", 4.5 * GiB, 2),
            sized("dev-hauke-tasks", 7.5 * GiB, 0, true),
          ],
          event: pullRequest,
        });

        expect(status).toBe("passed");
        // To the agents' queue, where Agents gives it to dev-hauke-tasks once it has room (`holdsWhole`).
        expect(placements.get("static")).toEqual({
          remote: true,
          offload: false,
          systems: ["aarch64-linux"],
        });
        expect(placements.get("lint")).toEqual({
          remote: true,
          offload: true,
          systems: ["aarch64-linux"],
        });
      }),
  );

  it.live(
    "that fits here waits for the busy agent that holds it while only a smaller agent has a free slot",
    () =>
      Effect.gen(function* () {
        // `static` fits this host's 5.5 GiB but not the tower's 4.5, and dev-hauke-tasks, which holds it, is
        // busy until it frees up later.
        let busy = true;

        const { status, placements } = yield* drive({
          steps: [task("static", ["aarch64-linux"])],
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* insertStep("app-1", "static", { started: 1000, finished: 2000 });
            yield* sql`update steps set memory_peak = ${5 * GiB} where run_id = 'app-1' and name = 'static'`;
          }),
          jobMemory: 5.5 * GiB,
          agents: () => [
            sized("tower", 4.5 * GiB, 2),
            sized("dev-hauke-tasks", 7.5 * GiB, busy ? 0 : 2, true),
          ],
          meanwhile: Effect.sleep("300 millis").pipe(
            Effect.andThen(Effect.sync(() => (busy = false))),
          ),
          event: pullRequest,
        });

        expect(status).toBe("passed");
        expect(placements.get("static")).toEqual({
          remote: true,
          offload: true,
          systems: ["aarch64-linux"],
        });
      }),
  );

  it.live("doesn't wait for an agent that holds it but offers no slots", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [task("static", ["aarch64-linux"])],
        seed: measured,
        jobMemory: 5.5 * GiB,
        agents: () => [
          sized("tower", 4.5 * GiB, 2),
          { ...sized("dev-hauke-tasks", 7.5 * GiB, 0, true), slots: 0 },
        ],
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(placements.get("static")).toEqual({
        remote: true,
        offload: true,
        systems: ["aarch64-linux"],
      });
    }),
  );

  it.live("waits for an agent that holds it and left the controller moments ago", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [task("static", ["aarch64-linux"])],
        seed: measured,
        jobMemory: 5.5 * GiB,
        agents: () => [
          sized("tower", 4.5 * GiB, 2),
          { ...sized("dev-hauke-tasks", 7.5 * GiB, 0, true), connected: false, graced: true },
        ],
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(placements.get("static")).toEqual({
        remote: true,
        offload: false,
        systems: ["aarch64-linux"],
      });
    }),
  );

  it.live(
    "goes to the agent that holds it when that comes back while it waits for a slot here",
    () =>
      Effect.gen(function* () {
        let back = false;

        const { status, placements } = yield* drive({
          steps: [task("lint"), task("static")],
          seed: measured,
          jobMemory: 5.5 * GiB,
          // Busy, so only the wait for it keeps the task from the slot that frees up here.
          agents: () =>
            back ? [{ ...sized("dev-hauke-tasks", 7.5 * GiB, 0), platform: "x86_64-linux" }] : [],
          work: (name) =>
            name === "lint"
              ? Effect.sleep("200 millis").pipe(
                  Effect.andThen(Effect.sync(() => (back = true))),
                  Effect.andThen(Effect.sleep("200 millis")),
                )
              : Effect.void,
          event: pullRequest,
        });

        expect(status).toBe("passed");
        expect(placements.get("lint")?.remote).toBe(false);
        expect(placements.get("static")).toMatchObject({ remote: true, offload: false });
      }),
  );

  it.live("and that takes long runs again on an agent after its worker died there", () =>
    Effect.gen(function* () {
      let tries = 0;

      const { status, jobs, placements } = yield* drive({
        steps: [task("static", ["aarch64-linux"])],
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertStep("app-1", "static", { started: 1000, finished: 11 * 60_000 });
          yield* sql`update steps set memory_peak = ${6 * GiB} where run_id = 'app-1' and name = 'static'`;
        }),
        jobMemory: 5.5 * GiB,
        agents: () => [sized("dev-hauke-tasks", 7.5 * GiB, 2, true)],
        result: () => (tries++ === 0 ? { _tag: "Died", message: "the worker is gone" } : undefined),
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["static", "static"]);
      expect(placements.get("static")?.remote).toBe(true);
    }),
  );

  // Before, nothing took it out of the agents' queue again.
  it.live.each([2000, 11 * 60_000])(
    "runs here once the agent it waited for is gone for good (usually %i ms)",
    (took) =>
      Effect.gen(function* () {
        let gone = false;

        const { status, jobs, placements } = yield* drive({
          steps: [task("static", ["aarch64-linux"])],
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* insertStep("app-1", "static", { started: 1000, finished: 1000 + took });
            yield* sql`update steps set memory_peak = ${6 * GiB} where run_id = 'app-1' and name = 'static'`;
          }),
          jobMemory: 5.5 * GiB,
          agents: () => (gone ? [] : [sized("dev-hauke-tasks", 7.5 * GiB, 0, true)]),
          meanwhile: Effect.sleep("200 millis").pipe(
            Effect.andThen(Effect.sync(() => (gone = true))),
          ),
          queues: true,
          placed: (_step, job) => !job.run.mirror.startsWith("http"),
          event: pullRequest,
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["static", "static"]);
        expect(placements.get("static")?.remote).toBe(false);
      }),
  );

  it.live("runs here while no agent could hold the whole of it", () =>
    Effect.gen(function* () {
      const { status, placements } = yield* drive({
        steps: [task("static", ["aarch64-linux"])],
        seed: measured,
        jobMemory: 5.5 * GiB,
        agents: () => [sized("tower", 4.5 * GiB, 0)],
        event: pullRequest,
      });

      expect(status).toBe("passed");
      expect(placements.get("static")).toEqual({ remote: false, offload: false, systems: [] });
    }),
  );
});
