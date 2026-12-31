import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Agents from "#/controller/Agents.ts";
import * as Slots from "#/controller/Slots.ts";
import * as Evaluators from "#/Evaluators.ts";
import * as HostMemory from "#/HostMemory.ts";
import { agentToken } from "#/Keys.ts";
import type { AgentOrder, Pool } from "#/Protocol.ts";

const auth = (name = "mac-a") => ({ token: agentToken("key", name), name });

/** Lets forked fibers and streams catch up. */
const ticks = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

const connect = (
  agents: Agents.Agents["Service"],
  {
    running = [],
    compatibility = 1,
    name = "mac-a",
    slots = 1,
    platform = "aarch64-darwin",
    build = "b1",
    evaluator = false,
    evaluates = false,
    portableOnly = false,
    reachesHosts = false,
    pools,
    deploys = null,
    memory = null,
    each = null,
    host,
    headroom = null,
    reach = null,
    room = null,
    builds,
    extraBuildMemory,
    evaluations,
    refusing = null,
    refusingBuilds = null,
    allowsReservedBuilds,
    records,
  }: {
    records?: boolean;
    builds?: number;
    extraBuildMemory?: number;
    evaluations?: number;
    refusing?: string | null;
    refusingBuilds?: string | null;
    allowsReservedBuilds?: boolean;
    memory?: number | null;
    each?: number | null;
    host?: string | null;
    headroom?: number | null;
    reach?: number | null;
    room?: HostMemory.Live | null;
    deploys?: string | null;
    evaluator?: boolean;
    evaluates?: boolean;
    portableOnly?: boolean;
    reachesHosts?: boolean;
    pools?: ReadonlyArray<Pool>;
    running?: ReadonlyArray<string>;
    compatibility?: number;
    name?: string;
    build?: string;
    slots?: number;
    platform?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const orders: Array<AgentOrder> = [];

    const fiber = yield* agents
      .connect(
        auth(name),
        {
          platform,
          slots,
          running,
          build,
          compatibility,
          evaluator,
          evaluates,
          portableOnly,
          reachesHosts,
          ...(pools === undefined ? {} : { pools }),
          deploys,
          memory,
          each,
          ...(host === undefined ? {} : { host }),
          headroom,
          reach,
          room,
          ...(builds === undefined ? {} : { builds }),
          ...(extraBuildMemory === undefined ? {} : { extraBuildMemory }),
          ...(evaluations === undefined ? {} : { evaluations }),
          refusing,
          refusingBuilds,
          ...(allowsReservedBuilds === undefined ? {} : { allowsReservedBuilds }),
          ...(records === undefined ? {} : { records }),
        },
        0,
      )
      .pipe(
        Stream.runForEach((order) => Effect.sync(() => orders.push(order))),
        Effect.forkChild,
      );

    yield* ticks;

    return { orders, fiber };
  });

/** The tower, which sleeps while idle; `wake` stands for its wake command, and counts its runs. */
const sleeping = (wake: Effect.Effect<unknown, { readonly message: string }>) => {
  const woken = { count: 0 };

  const tower = {
    name: "tower",
    platform: "x86_64-linux",
    wake: Effect.suspend(() => (woken.count++, wake)),
  };

  return { agents: Agents.make("key", 1, [tower], null, { tower: "tower" }), woken };
};

/** A job that waits for an x86_64-linux agent, with what it was told it waits for and its log. */
const waitFor = (agents: Agents.Agents["Service"], id: string, platform = "x86_64-linux") =>
  Effect.gen(function* () {
    const reasons: Array<string> = [];
    const log: Array<string> = [];

    const fiber = yield* Effect.forkChild(
      agents.run({ id, token: `t${id}` }, platform, {
        onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        onLog: (text) => Effect.sync(() => void log.push(text)),
      }),
    );

    yield* ticks;

    return { reasons, log, fiber };
  });

const waking = "an agent of x86_64-linux to take it; waking tower";

/** Moves the test clock and lets what that woke run, such as a wake's own fiber. */
const later = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(ticks));

describe("Agents", () => {
  it.effect("a job waits for an agent of its platform with a free slot", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const first = yield* Effect.forkChild(agents.run({ id: "a", token: "ta" }, "aarch64-darwin"));

      const second = yield* Effect.forkChild(
        agents.run({ id: "b", token: "tb" }, "aarch64-darwin"),
      );

      yield* ticks;
      const mac = yield* connect(agents);
      expect(mac.orders).toEqual([{ _tag: "Start", job: "a", token: "ta", pool: "trusted" }]);

      yield* agents.exited(auth(), "a", 0);
      expect(yield* Fiber.join(first)).toBe(0);
      yield* ticks;
      expect(mac.orders.at(-1)).toEqual({ _tag: "Start", job: "b", token: "tb", pool: "trusted" });

      yield* agents.stop("b");
      yield* ticks;
      expect(mac.orders.at(-1)).toEqual({ _tag: "Stop", job: "b" });
      yield* agents.exited(auth(), "b", 143);
      expect(yield* Fiber.join(second)).toBe(143);
    }),
  );

  it.effect("a reconnect keeps the workers the agent still runs and loses the others", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const before = yield* connect(agents);
      const kept = yield* Effect.forkChild(agents.run({ id: "a", token: "ta" }, "aarch64-darwin"));
      yield* ticks;
      yield* Fiber.interrupt(before.fiber);

      yield* connect(agents, { running: ["a"] });
      expect(agents.usage()).toEqual([
        {
          name: "mac-a",
          platform: "aarch64-darwin",
          slots: 1,
          running: 1,
          connected: true,
          graced: false,
          switching: false,
          build: "b1",
          compatibility: 1,
          current: true,
          evaluator: false,
          evaluates: false,
          portableOnly: false,
          reachesHosts: false,
          pools: ["trusted"],
          deploys: null,
          memory: null,
          each: null,
          host: null,
          builds: 0,
          free: 0,
          freeBuilds: 0,
          room: null,
          first: false,
          stale: false,
          refusing: null,
          refusingBuilds: null,
          leftAt: null,
          live: false,
        },
      ]);

      const again = yield* connect(agents);
      expect(yield* Fiber.join(kept)).toBe(-1);
      expect(agents.usage()[0]?.running).toBe(0);
      yield* Fiber.interrupt(again.fiber);
      yield* ticks;
      expect(agents.usage()[0]?.connected).toBe(false);
    }),
  );

  it.effect(
    "a job whose agent never comes back is lost five minutes after it left; one that comes back keeps it",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const before = yield* connect(agents);

        const kept = yield* Effect.forkChild(
          agents.run({ id: "a", token: "ta" }, "aarch64-darwin"),
        );

        yield* ticks;
        yield* Fiber.interrupt(before.fiber);

        // A short drop, as all seven agents had many times on 2 Dec: the worker ran on, and so does its job.
        yield* later("2 minutes");
        const back = yield* connect(agents, { running: ["a"] });
        yield* later("10 minutes");
        expect(kept.pollUnsafe()).toBeUndefined();

        const lost = yield* Effect.forkChild(agents.run({ id: "b", token: "tb" }, "x86_64-linux"));
        const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux" });
        expect(tower.orders).toEqual([{ _tag: "Start", job: "b", token: "tb", pool: "trusted" }]);
        yield* Fiber.interrupt(tower.fiber);
        yield* later("4 minutes");
        expect(lost.pollUnsafe()).toBeUndefined();
        yield* later("1 minute");
        expect(yield* Fiber.join(lost)).toBe(-1);

        yield* agents.exited(auth(), "a", 0);
        expect(yield* Fiber.join(kept)).toBe(0);
        yield* Fiber.interrupt(back.fiber);
      }),
  );

  it.effect("only agents of the controller's compatibility version get jobs", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 2);
      const job = yield* Effect.forkChild(agents.run({ id: "a", token: "ta" }, "aarch64-darwin"));
      const stale = yield* connect(agents, { compatibility: 1 });
      expect(stale.orders).toEqual([]);
      expect(agents.usage()[0]).toMatchObject({
        connected: true,
        compatibility: 1,
        current: false,
      });

      const current = yield* connect(agents, { compatibility: 2, name: "m2" });
      expect(current.orders).toEqual([{ _tag: "Start", job: "a", token: "ta", pool: "trusted" }]);
      yield* agents.exited(auth("m2"), "a", 0);
      expect(yield* Fiber.join(job)).toBe(0);
    }),
  );

  it.effect(
    "an agent's workers the controller doesn't know, as after a restart, are stopped before it gets new jobs",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const job = yield* Effect.forkChild(
          agents.run({ id: "new", token: "tn" }, "aarch64-darwin"),
        );

        yield* ticks;
        const mac = yield* connect(agents, { running: ["old"], slots: 2 });
        expect(mac.orders).toEqual([{ _tag: "Stop", job: "old" }]);
        expect(agents.usage()[0]?.running).toBe(1);

        yield* agents.exited(auth(), "old", 143);
        yield* ticks;
        expect(mac.orders.at(-1)).toEqual({
          _tag: "Start",
          job: "new",
          token: "tn",
          pool: "trusted",
        });
        yield* agents.exited(auth(), "new", 0);
        expect(yield* Fiber.join(job)).toBe(0);
      }),
  );

  it.effect(
    "a stopped worker keeps new jobs off its agent until it is gone, across a reconnect",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const before = yield* connect(agents, { slots: 2 });
        yield* Effect.forkChild(agents.run({ id: "a", token: "ta" }, "aarch64-darwin"));
        yield* ticks;
        yield* Fiber.interrupt(before.fiber);
        yield* agents.stop("a");

        const waiting = yield* Effect.forkChild(
          agents.run({ id: "b", token: "tb" }, "aarch64-darwin"),
        );

        const after = yield* connect(agents, { running: ["a"], slots: 2 });
        expect(after.orders).toEqual([{ _tag: "Stop", job: "a" }]);
        yield* agents.exited(auth(), "a", 143);
        yield* ticks;
        expect(after.orders.at(-1)).toEqual({
          _tag: "Start",
          job: "b",
          token: "tb",
          pool: "trusted",
        });
        yield* agents.exited(auth(), "b", 0);
        expect(yield* Fiber.join(waiting)).toBe(0);
      }),
  );

  it.effect("an agent takes jobs as it offers slots", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const mac = yield* connect(agents);
      yield* agents.offer(auth(), 0);

      const offloaded = yield* agents.run({ id: "a", token: "ta" }, "aarch64-darwin", {
        wait: false,
      });

      expect(offloaded).toBe(-2);

      const waiting = yield* Effect.forkChild(
        agents.run({ id: "b", token: "tb" }, "aarch64-darwin"),
      );

      yield* ticks;
      expect(mac.orders).toEqual([]);
      yield* agents.offer(auth(), 2);
      yield* ticks;
      expect(mac.orders).toEqual([{ _tag: "Start", job: "b", token: "tb", pool: "trusted" }]);
      expect(agents.usage()[0]).toMatchObject({ slots: 2, running: 1 });
      yield* agents.exited(auth(), "b", 0);
      expect(yield* Fiber.join(waiting)).toBe(0);
    }),
  );

  it.effect(
    "a job starts once an agent takes it, and an offloaded job no agent takes never does",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const started: Array<string> = [];
        const onPlaced = (job: string) => () => Effect.sync(() => void started.push(job));
        expect(
          yield* agents.run({ id: "a", token: "ta" }, "aarch64-darwin", {
            wait: false,
            onPlaced: onPlaced("a"),
          }),
        ).toBe(-2);

        const waiting = yield* Effect.forkChild(
          agents.run({ id: "b", token: "tb" }, "aarch64-darwin", { onPlaced: onPlaced("b") }),
        );

        yield* ticks;
        expect(started).toEqual([]);
        yield* connect(agents);
        expect(started).toEqual(["b"]);
        yield* agents.exited(auth(), "b", 0);
        expect(yield* Fiber.join(waiting)).toBe(0);
      }),
  );

  it.effect(
    "waiting jobs wake a sleeping agent's host at most once per two minutes, and a failed wake keeps them waiting",
    () =>
      Effect.gen(function* () {
        const { agents, woken } = sleeping(
          Effect.fail({
            message:
              "systemctl start calder-wake@tower.service exited with 1: Job failed.\nSee the journal.",
          }),
        );

        const failed =
          "an agent of x86_64-linux to take it; waking tower failed: systemctl start calder-wake@tower.service exited with 1: Job failed.";

        const a = yield* waitFor(agents, "a");
        expect(woken.count).toBe(1);
        expect(a.log).toEqual([
          "waking tower",
          "waking tower failed: systemctl start calder-wake@tower.service exited with 1: Job failed.",
        ]);
        expect(a.reasons).toEqual(["an agent of x86_64-linux to take it", waking, failed]);

        const b = yield* waitFor(agents, "b");
        expect(b.reasons).toEqual([failed]);
        yield* later("105 seconds");
        expect(woken.count).toBe(1);
        yield* later("15 seconds");
        expect(woken.count).toBe(2);
        expect(b.reasons.slice(-2)).toEqual([waking, failed]);

        const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 2 });
        expect(tower.orders).toEqual([
          { _tag: "Start", job: "a", token: "ta", pool: "trusted" },
          { _tag: "Start", job: "b", token: "tb", pool: "trusted" },
        ]);
        expect(a.log.at(-1)).toBe("tower connected after 0 s");
      }),
  );

  it.effect("a sleeper's host is woken only once its agent has been away for a minute", () =>
    Effect.gen(function* () {
      const { agents, woken } = sleeping(Effect.void);
      const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 1 });
      yield* Fiber.interrupt(tower.fiber);
      yield* ticks;
      yield* waitFor(agents, "a");
      yield* later("45 seconds");
      expect(woken.count).toBe(0);
      yield* later("15 seconds");
      expect(woken.count).toBe(1);
    }),
  );

  it.effect(
    "only a job that no connected agent of its platform takes wakes that platform's sleepers",
    () =>
      Effect.gen(function* () {
        const { agents, woken } = sleeping(Effect.void);
        expect(
          yield* agents.run({ id: "offloaded", token: "to" }, "x86_64-linux", { wait: false }),
        ).toBe(-2);
        yield* connect(agents, { name: "srv-x", platform: "x86_64-linux" });
        const a = yield* waitFor(agents, "a");
        expect(a.reasons).toEqual([]);
        yield* waitFor(agents, "mac", "aarch64-darwin");
        yield* later("5 minutes");
        expect(woken.count).toBe(0);

        const b = yield* waitFor(agents, "b");
        expect(woken.count).toBe(1);
        expect(b.reasons.at(-1)).toBe("a slot of srv-x; waking tower");
      }),
  );

  it.effect("a job wakes no sleeper whose agent said it runs no jobs of the job's pool", () =>
    Effect.gen(function* () {
      const { agents, woken } = sleeping(Effect.void);

      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        pools: ["trusted"],
      });

      yield* Fiber.interrupt(tower.fiber);
      yield* later("10 minutes");
      yield* Effect.forkChild(
        agents.run({ id: "pr", token: "pr" }, "x86_64-linux", { pool: "pr" }),
      );
      yield* later("5 minutes");
      expect(woken.count).toBe(0);

      yield* waitFor(agents, "trusted");
      expect(woken.count).toBe(1);
    }),
  );

  it.effect("a woken agent says how long it took to connect, and takes the waiting jobs", () =>
    Effect.gen(function* () {
      const { agents, woken } = sleeping(Effect.void);
      const a = yield* waitFor(agents, "a");
      yield* later("40 seconds");
      const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux" });
      expect(a.log).toEqual(["waking tower", "tower connected after 40 s"]);
      expect(tower.orders).toEqual([{ _tag: "Start", job: "a", token: "ta", pool: "trusted" }]);

      yield* Fiber.interrupt(tower.fiber);
      yield* agents.exited(auth("tower"), "a", 0);
      expect(yield* Fiber.join(a.fiber)).toBe(0);
      // Within two minutes of the last wake the host isn't woken again; the job checks every 15 s.
      yield* waitFor(agents, "b");
      yield* later("75 seconds");
      expect(woken.count).toBe(1);
      yield* later("15 seconds");
      expect(woken.count).toBe(2);
    }),
  );

  it.effect(
    "a wake whose agent doesn't connect in time keeps the job waiting and is tried again",
    () =>
      Effect.gen(function* () {
        const { agents, woken } = sleeping(Effect.never);
        const a = yield* waitFor(agents, "a");
        yield* later("179 seconds");
        expect(woken.count).toBe(1);
        expect(a.reasons.at(-1)).toBe(waking);
        yield* later("16 seconds");
        expect(a.log).toEqual([
          "waking tower",
          "tower didn't connect within 3 minutes of waking it",
          "waking tower",
        ]);
        expect(woken.count).toBe(2);
        expect(a.reasons.at(-1)).toBe(waking);
      }),
  );

  it.effect(
    "an evaluator agent takes evaluation jobs of any platform but no pull request's, and no tasks, and other agents no evaluations",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        // dev-hauke's evaluator, x86_64-linux too, offers no slot yet.
        const dev = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          slots: 0,
          evaluator: true,
        });

        const reasons: Array<string> = [];

        const task = yield* Effect.forkChild(
          agents.run({ id: "task", token: "tt" }, "x86_64-linux"),
        );

        const evaluation = yield* Effect.forkChild(
          agents.run({ id: "eval", token: "te" }, "aarch64-linux", {
            evaluation: true,
            onWaiting: (r) => Effect.sync(() => void reasons.push(r)),
          }),
        );

        // A pull request's evaluation would run its flake as the evaluator's user, beside the store's key.
        const pr = yield* Effect.forkChild(
          agents.run({ id: "pr-eval", token: "tp" }, "aarch64-linux", {
            evaluation: true,
            pool: "pr",
            wait: false,
          }),
        );

        yield* ticks;
        expect(reasons).toEqual(["an agent with room to evaluate it"]);
        // An x86_64-linux agent that doesn't evaluate takes the task, never the evaluation.
        const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 2 });
        expect(tower.orders).toEqual([
          { _tag: "Start", job: "task", token: "tt", pool: "trusted" },
        ]);
        // The evaluator takes the evaluation once it has a slot, and no task.
        yield* agents.offer(auth("dev-hauke"), 2);
        yield* ticks;
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "eval", token: "te", pool: "trusted", evaluation: true },
        ]);
        expect(yield* Fiber.join(pr)).toBe(-2);

        const another = yield* Effect.forkChild(
          agents.run({ id: "task2", token: "t2" }, "x86_64-linux"),
        );

        yield* ticks;
        expect(dev.orders).toHaveLength(1);
        expect(tower.orders.at(-1)).toEqual({
          _tag: "Start",
          job: "task2",
          token: "t2",
          pool: "trusted",
        });
        expect(agents.usage().find((a) => a.name === "dev-hauke")?.evaluator).toBe(true);

        yield* agents.exited(auth("dev-hauke"), "eval", 0);
        yield* agents.exited(auth("tower"), "task", 0);
        yield* agents.exited(auth("tower"), "task2", 0);
        expect([
          yield* Fiber.join(task),
          yield* Fiber.join(evaluation),
          yield* Fiber.join(another),
        ]).toEqual([0, 0, 0]);
      }),
  );

  it.effect(
    "an evaluation waits behind a busy evaluator, and gives up once the evaluators stall or the last one left",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // With no evaluator connected it doesn't wait at all.
        expect(
          yield* agents.run({ id: "none", token: "t" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        ).toBe(-2);

        // A busy evaluator: the job waits for its slot past two minutes, and gets it once the slot frees.
        const dev = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
        });

        const busy = yield* Effect.forkChild(
          agents.run({ id: "busy", token: "tb" }, "aarch64-linux", { evaluation: true }),
        );

        yield* ticks;

        const waiting = yield* Effect.forkChild(
          agents.run({ id: "late", token: "tl" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* TestClock.adjust("5 minutes");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* agents.exited(auth("dev-hauke"), "busy", 0);
        yield* ticks;
        expect(dev.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
          "busy",
          "late",
        ]);
        yield* agents.exited(auth("dev-hauke"), "late", 0);
        expect(yield* Fiber.join(waiting)).toBe(0);
        yield* Fiber.join(busy);

        // A job the evaluator has run for longer than the cap no longer counts as progress: the controller
        // has stopped it by then (Agents `evaluationTimeout`), so it is a hung evaluation.
        const hung = yield* Effect.forkChild(
          agents.run({ id: "hung", token: "th" }, "aarch64-linux", { evaluation: true }),
        );

        yield* ticks;

        const behind = yield* Effect.forkChild(
          agents.run({ id: "behind", token: "tbh" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* TestClock.adjust("44 minutes");
        expect(behind.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("3 minutes");
        expect(yield* Fiber.join(behind)).toBe(-2);
        yield* agents.exited(auth("dev-hauke"), "hung", 0);
        yield* Fiber.join(hung);

        // An evaluator that offers no slots and runs nothing has stalled: the job gives up after two minutes.
        yield* agents.offer(auth("dev-hauke"), 0);

        const stalled = yield* Effect.forkChild(
          agents.run({ id: "stalled", token: "ts" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* TestClock.adjust("119 seconds");
        expect(stalled.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("15 seconds");
        expect(yield* Fiber.join(stalled)).toBe(-2);

        // An evaluator that loses the controller for a few seconds keeps the evaluations waiting for it, as
        // does a new one in that time; once none came back for 10 minutes, they give up.
        // An evaluator that comes back within that keeps them, also when it drops again soon after: the
        // first drop's timer then does nothing, and the second drop has a timer of its own.
        const flapping = yield* Effect.forkChild(
          agents.run({ id: "flapping", token: "tf" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* Fiber.interrupt(dev.fiber);
        yield* ticks;
        yield* TestClock.adjust("10 seconds");

        const again = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
          slots: 0,
        });

        yield* ticks;
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.interrupt(again.fiber);
        yield* ticks;
        yield* TestClock.adjust("15 seconds");
        expect(flapping.pollUnsafe()).toBeUndefined();

        const dev2 = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
        });

        yield* ticks;
        expect(dev2.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["flapping"]);
        yield* agents.exited(auth("dev-hauke"), "flapping", 0);
        expect(yield* Fiber.join(flapping)).toBe(0);
        yield* agents.offer(auth("dev-hauke"), 0);

        const left = yield* Effect.forkChild(
          agents.run({ id: "left", token: "tx" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;

        const back = yield* Effect.forkChild(
          agents.run({ id: "back", token: "tbk" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* Fiber.interrupt(dev2.fiber);
        yield* ticks;
        yield* TestClock.adjust("10 seconds");
        expect(left.pollUnsafe()).toBeUndefined();

        // Asked while the evaluator is away for a moment, an evaluation waits too.
        const meanwhile = yield* Effect.forkChild(
          agents.run({ id: "meanwhile", token: "tm" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        expect(meanwhile.pollUnsafe()).toBeUndefined();
        // Its absence isn't a stall: they wait past `within`, up to 10 minutes from when it left.
        yield* TestClock.adjust("9 minutes");
        expect(left.pollUnsafe()).toBeUndefined();
        expect(meanwhile.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 minute");
        expect(yield* Fiber.join(left)).toBe(-2);
        expect(yield* Fiber.join(back)).toBe(-2);
        expect(yield* Fiber.join(meanwhile)).toBe(-2);
        // Long gone, an evaluation doesn't wait at all.
        expect(
          yield* agents.run({ id: "later", token: "tla" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        ).toBe(-2);
      }),
  );

  it.effect(
    "an evaluation counts only the time an evaluator stayed connected toward its stall, and gives up once none takes evaluations",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const evaluator = {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
          slots: 0,
        };

        let dev = yield* connect(agents, evaluator);

        const waiting = yield* Effect.forkChild(
          agents.run({ id: "flap", token: "tf" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;

        // It offers no slots and is back for a second at each look, after dropping between them: a connection
        // that wasn't there at the last look counts for none of the time since.
        for (let i = 0; i < 12; i++) {
          yield* later("14 seconds");
          yield* Fiber.interrupt(dev.fiber);
          dev = yield* connect(agents, evaluator);
          yield* later("1 second");
        }

        expect(waiting.pollUnsafe()).toBeUndefined();
        // Connected for two minutes without a job, it has stalled.
        yield* later("2 minutes");
        yield* later("15 seconds");
        expect(yield* Fiber.join(waiting)).toBe(-2);

        // Replaced by an agent of another Calder, no evaluator takes evaluations: those waiting give up as
        // when the last one left, with a stall limit or without.
        const replaced = yield* Effect.forkChild(
          agents.run({ id: "replaced", token: "tr" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        const unlimited = yield* Effect.forkChild(
          agents.run({ id: "unlimited", token: "tu" }, "aarch64-linux", { evaluation: true }),
        );

        yield* ticks;
        yield* connect(agents, { ...evaluator, compatibility: 2 });
        yield* later("9 minutes");
        expect(replaced.pollUnsafe()).toBeUndefined();
        expect(unlimited.pollUnsafe()).toBeUndefined();
        yield* later("1 minute");
        expect(yield* Fiber.join(replaced)).toBe(-2);
        expect(yield* Fiber.join(unlimited)).toBe(-2);
      }),
  );

  it.effect(
    "an evaluation stalls behind an idle evaluator that stays, though another one flaps",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* connect(agents, { name: "steady", evaluator: true, slots: 0 });
        const flapper = { name: "flapper", evaluator: true, slots: 0 };
        let flapping = yield* connect(agents, flapper);

        const waiting = yield* Effect.forkChild(
          agents.run({ id: "w", token: "tw" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;

        for (let i = 0; i < 9; i++) {
          yield* later("14 seconds");
          yield* Fiber.interrupt(flapping.fiber);
          flapping = yield* connect(agents, flapper);
          yield* later("1 second");
        }

        expect(yield* Fiber.join(waiting)).toBe(-2);
      }),
  );

  it.effect(
    "after the controller's start, evaluations wait for an evaluator agent as after the last one left",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* agents.started;
        expect(yield* agents.evaluating("trusted")).toBe(true);

        const early = yield* Effect.forkChild(
          agents.run({ id: "early", token: "te" }, "aarch64-linux", {
            evaluation: true,
            within: "2 minutes",
          }),
        );

        yield* ticks;
        yield* later("3 minutes");
        expect(early.pollUnsafe()).toBeUndefined();

        const dev = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
        });

        expect(dev.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["early"]);
        yield* agents.exited(auth("dev-hauke"), "early", 0);
        expect(yield* Fiber.join(early)).toBe(0);

        // Where none connects, they give up 10 minutes after the start.
        const alone = Agents.make("key", 1);
        yield* alone.started;

        const waiting = yield* Effect.forkChild(
          alone.run({ id: "w", token: "tw" }, "aarch64-linux", { evaluation: true }),
        );

        yield* ticks;
        yield* later("9 minutes");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* later("1 minute");
        expect(yield* Fiber.join(waiting)).toBe(-2);
        expect(yield* alone.evaluating("trusted")).toBe(false);
      }),
  );

  it.effect(
    "evaluations go to the evaluator agents while one is connected or left less than 10 minutes ago",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        expect(yield* agents.evaluating("trusted")).toBe(false);

        // An agent of an older Calder takes no evaluation.
        const old = yield* connect(agents, { name: "old", evaluator: true, compatibility: 0 });
        expect(yield* agents.evaluating("trusted")).toBe(false);
        yield* Fiber.interrupt(old.fiber);

        const dev = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          evaluator: true,
        });

        expect(yield* agents.evaluating("trusted")).toBe(true);
        yield* Fiber.interrupt(dev.fiber);
        yield* later("9 minutes");
        expect(yield* agents.evaluating("trusted")).toBe(true);
        yield* later("1 minute");
        expect(yield* agents.evaluating("trusted")).toBe(false);
      }),
  );

  it.effect(
    "a job that may also run on other platforms goes to an agent of any of them, its own platform's first, and hears which before the agent does",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux" });
        const vm = yield* connect(agents, { name: "m1-linux", platform: "aarch64-linux" });
        const heard: Array<string> = [];

        const assigned =
          (job: string, orders: ReadonlyArray<AgentOrder>) =>
          (agent: { name: string; platform: string }) =>
            void heard.push(
              `${job} to ${agent.name} (${agent.platform}) after ${orders.length} orders`,
            );

        const first = yield* Effect.forkChild(
          agents.run({ id: "a", token: "ta" }, "aarch64-linux", {
            wait: false,
            also: ["x86_64-linux"],
            assigned: assigned("a", vm.orders),
          }),
        );

        yield* ticks;

        const second = yield* Effect.forkChild(
          agents.run({ id: "b", token: "tb" }, "aarch64-linux", {
            wait: false,
            also: ["x86_64-linux"],
            assigned: assigned("b", tower.orders),
          }),
        );

        yield* ticks;
        expect(heard).toEqual([
          "a to m1-linux (aarch64-linux) after 0 orders",
          "b to tower (x86_64-linux) after 0 orders",
        ]);
        expect(vm.orders).toEqual([{ _tag: "Start", job: "a", token: "ta", pool: "trusted" }]);
        expect(tower.orders).toEqual([{ _tag: "Start", job: "b", token: "tb", pool: "trusted" }]);
        // Without `also` only its own platform's agents take it, and none has a slot left.
        expect(yield* agents.run({ id: "c", token: "tc" }, "aarch64-linux", { wait: false })).toBe(
          -2,
        );
        yield* agents.exited(auth("m1-linux"), "a", 0);
        yield* agents.exited(auth("tower"), "b", 0);
        expect(yield* Fiber.join(first)).toBe(0);
        expect(yield* Fiber.join(second)).toBe(0);
      }),
  );

  it.effect(
    "an agent that takes only other systems' tasks takes none of its own platform's jobs",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 2,
          portableOnly: true,
        });

        // Pinned to x86_64-linux, which a plain agent of it takes, though none is there yet.
        expect(
          yield* agents.run({ id: "pinned", token: "tp" }, "x86_64-linux", { wait: false }),
        ).toBe(-2);
        expect(
          yield* agents.run({ id: "own", token: "to" }, "aarch64-linux", { wait: false }),
        ).toBe(-2);
        // With a plain agent of the job's own platform free too, the portable task takes the slot only the
        // portable-only agent can fill, and leaves the plain one to jobs that need it.
        const vm = yield* connect(agents, { name: "m1-linux", platform: "aarch64-linux" });

        const portable = yield* Effect.forkChild(
          agents.run({ id: "portable", token: "tq" }, "aarch64-linux", {
            wait: false,
            also: ["x86_64-linux"],
          }),
        );

        yield* ticks;
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "portable", token: "tq", pool: "trusted" },
        ]);

        const pinned = yield* Effect.forkChild(
          agents.run({ id: "aarch64", token: "ta" }, "aarch64-linux", { wait: false }),
        );

        yield* ticks;
        expect(vm.orders).toEqual([
          { _tag: "Start", job: "aarch64", token: "ta", pool: "trusted" },
        ]);
        yield* agents.exited(auth("dev-hauke-tasks"), "portable", 0);
        yield* agents.exited(auth("m1-linux"), "aarch64", 0);
        expect(yield* Fiber.join(portable)).toBe(0);
        expect(yield* Fiber.join(pinned)).toBe(0);
      }),
  );

  it.effect(
    "pull requests' jobs go only to agents that run them in their host's sandbox, with the controller's allowlist",
    () =>
      Effect.gen(function* () {
        const egress = { allow: ["registry.npmjs.org"], allowPrivate: ["git.schnau.dev:443"] };
        const agents = Agents.make("key", 1, [], egress);
        const plain = yield* connect(agents, { name: "m1-linux", platform: "x86_64-linux" });
        expect(
          yield* agents.run({ id: "pr", token: "tp" }, "x86_64-linux", { wait: false, pool: "pr" }),
        ).toBe(-2);
        expect(
          yield* agents.run({ id: "fork", token: "tf" }, "x86_64-linux", {
            wait: false,
            pool: "fork",
          }),
        ).toBe(-2);
        expect(plain.orders).toEqual([]);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 4,
          pools: ["pr", "fork", "trusted"],
          reachesHosts: true,
        });

        expect(agents.usage().find((a) => a.name === "tower")?.pools).toEqual([
          "pr",
          "fork",
          "trusted",
        ]);

        const jobs = yield* Effect.forEach(
          [
            ["pr", "pr", []],
            ["fork", "fork", []],
            ["push", "trusted", []],
            ["e2e", "pr", ["*.preview.example"]],
          ] as const,
          ([id, pool, reach]) =>
            Effect.forkChild(
              agents.run({ id, token: `t${id}` }, "x86_64-linux", { wait: false, pool, reach }),
            ),
        );

        yield* ticks;
        expect(tower.orders).toEqual([
          { _tag: "Start", job: "pr", token: "tpr", pool: "pr", egress },
          { _tag: "Start", job: "fork", token: "tfork", pool: "fork", egress },
          // A task that reaches hosts gets them beside the controller's allowlist.
          {
            _tag: "Start",
            job: "e2e",
            token: "te2e",
            pool: "pr",
            egress: { ...egress, reach: ["*.preview.example"] },
          },
        ]);
        // A trusted job may go to either.
        expect(plain.orders).toEqual([
          { _tag: "Start", job: "push", token: "tpush", pool: "trusted" },
        ]);

        for (const id of ["pr", "fork", "e2e"]) yield* agents.exited(auth("tower"), id, 0);
        yield* agents.exited(auth("m1-linux"), "push", 0);

        for (const job of jobs) expect(yield* Fiber.join(job)).toBe(0);
      }),
  );

  it.effect("a job that reaches hosts goes only to an agent whose egress proxies admit them", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1, [], { allow: [], allowPrivate: [] });
      // An agent from before `reach` would drop it from the job's policy.
      const old = yield* connect(agents, { name: "old", platform: "x86_64-linux", pools: ["pr"] });

      const reach = { wait: false, pool: "pr", reach: ["*.preview.example"] } as const;
      expect(yield* agents.run({ id: "e2e", token: "t" }, "x86_64-linux", reach)).toBe(-2);
      expect(old.orders).toEqual([]);

      const current = yield* connect(agents, {
        name: "current",
        platform: "x86_64-linux",
        pools: ["pr"],
        reachesHosts: true,
      });

      const job = yield* Effect.forkChild(
        agents.run({ id: "e2e", token: "t" }, "x86_64-linux", reach),
      );

      yield* ticks;
      expect(current.orders.map((o) => o._tag === "Start" && o.job)).toEqual(["e2e"]);
      expect(old.orders).toEqual([]);
      yield* agents.exited(auth("current"), "e2e", 0);
      expect(yield* Fiber.join(job)).toBe(0);
    }),
  );

  it.effect("without a key no agent may connect", () =>
    Effect.gen(function* () {
      const refused = yield* Agents.make(null)
        .connect(
          auth(),
          {
            platform: "aarch64-darwin",
            slots: 1,
            running: [],
            build: "b1",
            compatibility: 1,
          },
          0,
        )
        .pipe(Stream.runDrain, Effect.flip);

      expect(refused._tag).toBe("Unauthorized");
    }),
  );

  it.effect(
    "an agent's own token admits its name and no other, so no other agent takes its deploys",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { tower: "tower" });

        const tower = {
          platform: "x86_64-linux",
          slots: 0,
          running: [],
          build: "b1",
          compatibility: 1,
          deploys: "tower",
        };

        for (const token of [agentToken("key", "m1"), agentToken("other", "tower")]) {
          const refused = yield* agents
            .connect({ token, name: "tower" }, tower, 0)
            .pipe(Stream.runDrain, Effect.flip);

          expect(refused._tag).toBe("Unauthorized");
        }

        yield* agents
          .connect({ token: agentToken("key", "tower"), name: "tower" }, tower, 0)
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* ticks;
        expect(agents.usage().map((a) => [a.name, a.connected])).toEqual([["tower", true]]);
      }),
  );
});

describe("host deploys", () => {
  it.effect(
    "go only to the agent that deploys the host, without a slot, and leave its slots to other jobs",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { tower: "tower", dev: "dev" });
        const reasons: Array<string> = [];

        const deploy = yield* Effect.forkChild(
          agents.run({ id: "d", token: "td" }, "x86_64-linux", {
            host: "tower",
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
          }),
        );

        yield* ticks;

        // An agent of the platform with a free slot that deploys another host doesn't take it.
        const other = yield* connect(agents, {
          name: "dev",
          platform: "x86_64-linux",
          deploys: "dev",
        });

        expect(other.orders).toEqual([]);
        expect(reasons).toEqual(["tower's agent to connect"]);

        // A deploy-only agent, with no slots, takes it and still offers its slots to nothing.
        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 0,
          deploys: "tower",
        });

        expect(tower.orders).toEqual([
          { _tag: "Start", job: "d", token: "td", pool: "trusted", deploy: true },
        ]);
        expect(agents.usage().find((a) => a.name === "tower")).toMatchObject({
          deploys: "tower",
          running: 1,
          free: 0,
        });

        // Only tower ends it.
        yield* agents.exited(auth("dev"), "d", 0);
        expect(agents.agentOf("d")).toBe("tower");

        yield* agents.exited(auth("tower"), "d", 0);
        expect(yield* Fiber.join(deploy)).toBe(0);
      }),
  );

  describe("builds", () => {
    const drv = (n: number) => `/nix/store/${String(n).repeat(32)}-host.drv`;

    const build = (agents: Agents.Agents["Service"], id: string, n: number, pool?: Pool) =>
      Effect.forkChild(
        agents.run({ id, token: `t${id}` }, "x86_64-linux", {
          build: drv(n),
          ...(pool === undefined ? {} : { pool }),
        }),
      );

    const started = (orders: ReadonlyArray<AgentOrder>) =>
      orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

    it.effect(
      "go to an agent of their system that builds, in its build slots beside its slots",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);

          // Takes other systems' tasks only, and no builds: its host's Nix builds nothing for the controller.
          const tasks = yield* connect(agents, {
            name: "dev-hauke-tasks",
            platform: "x86_64-linux",
            slots: 2,
            portableOnly: true,
          });

          const tower = yield* connect(agents, {
            name: "tower",
            platform: "x86_64-linux",
            builds: 1,
          });

          yield* Effect.forkChild(agents.run({ id: "t", token: "tt" }, "x86_64-linux"));
          yield* build(agents, "b1", 1);
          const second = yield* build(agents, "b2", 2);
          yield* ticks;

          // The task fills the tower's one slot, and the first build its one build slot.
          expect(tower.orders).toEqual([
            { _tag: "Start", job: "t", token: "tt", pool: "trusted" },
            { _tag: "Start", job: "b1", token: "tb1", pool: "trusted", build: drv(1) },
          ]);
          expect(started(tasks.orders)).toEqual([]);
          expect(agents.usage().find((a) => a.name === "tower")).toMatchObject({
            builds: 1,
            freeBuilds: 0,
            free: 0,
          });

          yield* agents.exited(auth("tower"), "b1", 0);
          yield* ticks;
          expect(started(tower.orders)).toEqual(["t", "b1", "b2"]);
          yield* agents.exited(auth("tower"), "b2", 0);
          expect(yield* Fiber.join(second)).toBe(0);
        }),
    );

    it.effect(
      "that are tasks without a secret also go to an agent for other systems' tasks, once no other has room",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const on = { platform: "x86_64-linux", slots: 2 };

          const dev = yield* connect(agents, {
            ...on,
            name: "dev-hauke-tasks",
            portableOnly: true,
          });

          const tower = yield* connect(agents, { ...on, name: "tower", slots: 1 });

          const run = (id: string, options: Parameters<typeof agents.run>[2] = {}) =>
            Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", options)).pipe(
              Effect.andThen(ticks),
            );

          yield* run("first", { secretless: true });
          expect([started(tower.orders), started(dev.orders)]).toEqual([["first"], []]);

          yield* run("play", { secretless: false });
          yield* run("unknown");
          yield* run("ota-export", { secretless: true });
          expect([started(tower.orders), started(dev.orders)]).toEqual([["first"], ["ota-export"]]);

          // An older or later one doesn't change where those with a secret may go.
          yield* agents.exited(auth("tower"), "first", 0);
          yield* ticks;
          yield* agents.exited(auth("tower"), "play", 0);
          yield* ticks;
          expect([started(tower.orders), started(dev.orders)]).toEqual([
            ["first", "play", "unknown"],
            ["ota-export"],
          ]);
        }),
    );

    it.effect.each([{ prefer: ["dev-hauke-tasks"] }, { prefer: ["tower", "dev-hauke-tasks"] }])(
      "that are tasks without a secret go to a plain agent with room, also if another has their workspace ($prefer)",
      ({ prefer }) =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const on = { platform: "x86_64-linux", slots: 1 };

          const dev = yield* connect(agents, {
            ...on,
            name: "dev-hauke-tasks",
            portableOnly: true,
          });

          const tower = yield* connect(agents, { ...on, name: "tower" });

          for (const id of ["first", "second"])
            yield* Effect.forkChild(
              agents.run({ id, token: id }, "x86_64-linux", { secretless: true, prefer }),
            );

          yield* ticks;
          expect([started(tower.orders), started(dev.orders)]).toEqual([["first"], ["second"]]);
        }),
    );

    it.effect("go only to an agent of their system and pool, and wait for a busy one", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const reasons: Array<string> = [];

        const m1 = yield* connect(agents, {
          name: "m1",
          builds: 1,
          pools: ["pr", "default-branch"],
        });

        // No agent builds x86_64-linux, and m1 takes no trusted job.
        expect(
          yield* agents.run({ id: "x86", token: "tx" }, "x86_64-linux", { build: drv(1) }),
        ).toBe(-2);
        expect(
          yield* agents.run({ id: "trusted", token: "tt" }, "aarch64-darwin", { build: drv(2) }),
        ).toBe(-2);

        yield* Effect.forkChild(
          agents.run({ id: "pr", token: "tp" }, "aarch64-darwin", { build: drv(3), pool: "pr" }),
        );
        yield* Effect.forkChild(
          agents.run({ id: "next", token: "tn" }, "aarch64-darwin", {
            build: drv(4),
            pool: "pr",
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
          }),
        );
        yield* ticks;

        expect(started(m1.orders)).toEqual(["pr"]);
        expect(reasons).toEqual(["an agent of aarch64-darwin that builds to take it"]);
      }),
    );

    it.effect("hold none of the agent's memory", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          builds: 1,
          memory: 4 * 1024 ** 3,
        });

        yield* build(agents, "b", 1);
        yield* Effect.forkChild(
          agents.run({ id: "t", token: "tt" }, "x86_64-linux", { memory: 4 * 1024 ** 3 }),
        );
        yield* ticks;

        expect(started(tower.orders)).toEqual(["b", "t"]);
      }),
    );

    it.effect(
      "stop waiting once no agent that builds their system is left, and come back at once without one",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);

          const tower = yield* connect(agents, {
            name: "tower",
            platform: "x86_64-linux",
            builds: 1,
          });

          const first = yield* build(agents, "b1", 1);
          const second = yield* build(agents, "b2", 2);
          yield* ticks;
          yield* Fiber.interrupt(tower.fiber);

          // Away for less than its grace, it may come back.
          yield* later("4 minutes");
          expect(second.pollUnsafe()).toBeUndefined();

          yield* later("1 minute");
          expect(yield* Fiber.join(second)).toBe(-2);
          expect(yield* Fiber.join(first)).toBe(-1);
          expect(
            yield* agents.run({ id: "b3", token: "tb3" }, "x86_64-linux", { build: drv(3) }),
          ).toBe(-2);
        }),
    );

    it.effect("stop waiting once the last agent that builds them came back without builds", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          builds: 1,
        });

        yield* build(agents, "b1", 1);
        const second = yield* build(agents, "b2", 2);
        yield* ticks;
        yield* Fiber.interrupt(tower.fiber);
        yield* connect(agents, { name: "tower", platform: "x86_64-linux", running: ["b1"] });

        expect(yield* Fiber.join(second)).toBe(-2);
      }),
    );

    it.effect("count as waiting for the agents of their system and pool only", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          builds: 1,
          pools: ["trusted", "pr"],
        });
        yield* build(agents, "b1", 1);
        yield* build(agents, "b2", 2, "pr");
        yield* ticks;

        expect(agents.waitingBuilds("x86_64-linux", "pr")).toBe(1);
        expect(agents.waitingBuilds("x86_64-linux", "trusted")).toBe(0);
        expect(agents.waitingBuilds("aarch64-darwin", "pr")).toBe(0);
      }),
    );

    it.effect("offloaded, come back at once when no agent has a free build slot", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* connect(agents, { name: "tower", platform: "x86_64-linux", builds: 1 });
        yield* build(agents, "b1", 1);
        yield* ticks;

        expect(
          yield* agents.run({ id: "b2", token: "tb2" }, "x86_64-linux", {
            build: drv(2),
            wait: false,
          }),
        ).toBe(-2);
      }),
    );
  });

  it.effect("a running deploy takes none of the agent's slots", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1, [], null, { tower: "tower" });

      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        deploys: "tower",
      });

      yield* Effect.forkChild(
        agents.run({ id: "d", token: "td" }, "x86_64-linux", { host: "tower" }),
      );
      yield* Effect.forkChild(agents.run({ id: "t", token: "tt" }, "x86_64-linux"));
      yield* ticks;

      expect(tower.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["d", "t"]);
    }),
  );

  it.effect(
    "waits while the host sleeps without waking it, and deploys once its agent connects",
    () =>
      Effect.gen(function* () {
        const { agents, woken } = sleeping(Effect.void);

        const deploy = yield* Effect.forkChild(
          agents.run({ id: "d", token: "td" }, "x86_64-linux", { host: "tower" }),
        );

        yield* later("10 minutes");
        expect(woken.count).toBe(0);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          deploys: "tower",
        });

        expect(tower.orders).toEqual([
          { _tag: "Start", job: "d", token: "td", pool: "trusted", deploy: true },
        ]);
        yield* agents.exited(auth("tower"), "d", 0);
        expect(yield* Fiber.join(deploy)).toBe(0);
      }),
  );

  it.effect("go to the agent the controller's config names, whatever another agent announces", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1, [], null, { tower: "tower" });
      yield* Effect.forkChild(
        agents.run({ id: "d", token: "td" }, "x86_64-linux", { host: "tower" }),
      );
      yield* ticks;

      const impostor = yield* connect(agents, {
        name: "m1",
        platform: "x86_64-linux",
        deploys: "tower",
      });

      expect(impostor.orders).toEqual([]);
      expect(agents.usage().find((a) => a.name === "m1")?.deploys).toBe(null);

      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        deploys: "tower",
      });

      expect(tower.orders).toEqual([
        { _tag: "Start", job: "d", token: "td", pool: "trusted", deploy: true },
      ]);
    }),
  );

  it.effect(
    "outlast their agent's absence longer than other jobs, since a switch may cut the host off",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { tower: "tower" });

        const deploy = yield* Effect.forkChild(
          agents.run({ id: "d", token: "td" }, "x86_64-linux", { host: "tower" }),
        );

        const task = yield* Effect.forkChild(agents.run({ id: "t", token: "tt" }, "x86_64-linux"));

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          deploys: "tower",
        });

        yield* Fiber.interrupt(tower.fiber);

        yield* later("6 minutes");
        expect(yield* Fiber.join(task)).toBe(-1);
        expect(deploy.pollUnsafe()).toBeUndefined();

        // The agent comes back with the deploy's worker still running, and the deploy goes on.
        yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          deploys: "tower",
          running: ["d"],
        });
        yield* later("40 minutes");
        expect(deploy.pollUnsafe()).toBeUndefined();
        yield* agents.exited(auth("tower"), "d", 0);
        expect(yield* Fiber.join(deploy)).toBe(0);
      }),
  );
});

describe("a host's deploys", () => {
  it.effect(
    "wait for an away agent once it stayed away past its grace, since it left or the controller's start",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { tower: "tower" });
        const start = yield* Clock.currentTimeMillis;
        yield* agents.started;

        // Agents connect only after the controller started.
        expect(yield* agents.awaySince("tower")).toBeNull();
        yield* later("5 minutes");
        expect(yield* agents.awaySince("tower")).toEqual({ since: start, left: false });

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          deploys: "tower",
        });

        expect(yield* agents.awaySince("tower")).toBeNull();
        const left = yield* Clock.currentTimeMillis;
        yield* Fiber.interrupt(tower.fiber);
        yield* later("4 minutes");
        expect(yield* agents.awaySince("tower")).toBeNull();
        yield* later("1 minute");
        expect(yield* agents.awaySince("tower")).toEqual({ since: left, left: true });
        expect(agents.usage().find((a) => a.name === "tower")?.leftAt).toBe(left);
      }),
  );
});

describe("an agent whose host admits no jobs", () => {
  const floor = "1.0 GiB free, below the 30 GiB floor";

  it.effect(
    "takes only its deploys, its platform's jobs go to another agent or say why they wait, and it takes them again once its host admits",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { m1: "m1" });

        const m1 = yield* connect(agents, {
          name: "m1",
          slots: 2,
          builds: 2,
          deploys: "m1",
          refusing: floor,
        });

        const job = yield* waitFor(agents, "job", "aarch64-darwin");

        const build = yield* Effect.forkChild(
          agents.run({ id: "build", token: "tb" }, "aarch64-darwin", { build: "/nix/store/x.drv" }),
        );

        const deploy = yield* Effect.forkChild(
          agents.run({ id: "deploy", token: "td" }, "aarch64-darwin", { host: "m1" }),
        );

        yield* ticks;
        expect(m1.orders).toEqual([
          { _tag: "Start", job: "deploy", token: "td", pool: "trusted", deploy: true },
        ]);
        expect(job.reasons.at(-1)).toBe(
          `an agent of aarch64-darwin to take it; m1's host admits no jobs: ${floor}`,
        );
        expect(agents.usage().find((a) => a.name === "m1")).toMatchObject({
          refusing: floor,
          free: 0,
          freeBuilds: 0,
        });

        // Another Mac takes the job, as mbp does once m1 offers no slots.
        const mbp = yield* connect(agents, { name: "mbp", slots: 1 });
        expect(mbp.orders).toEqual([{ _tag: "Start", job: "job", token: "tjob", pool: "trusted" }]);

        // A host that admits jobs again takes the build, and those that wait say so in their logs.
        const next = yield* waitFor(agents, "next", "aarch64-darwin");
        yield* agents.offer(auth("m1"), 2, null, null);
        yield* ticks;
        expect(m1.orders.slice(1)).toEqual([
          { _tag: "Start", job: "build", token: "tb", pool: "trusted", build: "/nix/store/x.drv" },
          { _tag: "Start", job: "next", token: "tnext", pool: "trusted" },
        ]);
        expect(next.log).toContain("m1's host admits jobs again");

        yield* agents.exited(auth("m1"), "deploy", 0);
        yield* agents.exited(auth("m1"), "build", 0);
        expect(yield* Fiber.join(deploy)).toBe(0);
        expect(yield* Fiber.join(build)).toBe(0);
      }),
  );

  it.effect("that turns to refusing tells the jobs that wait for it, and takes none", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const m1 = yield* connect(agents, { name: "m1", slots: 1 });
      const busy = yield* waitFor(agents, "busy", "aarch64-darwin");
      const job = yield* waitFor(agents, "job", "aarch64-darwin");

      yield* agents.offer(auth("m1"), 0, null, floor);
      yield* ticks;
      expect(job.log).toContain(`m1's host admits no jobs: ${floor}`);
      expect(job.reasons.at(-1)).toBe(
        `an agent of aarch64-darwin to take it; m1's host admits no jobs: ${floor}`,
      );

      // Its slot comes free while it refuses, and the job keeps waiting.
      yield* agents.exited(auth("m1"), "busy", 0);
      expect(yield* Fiber.join(busy.fiber)).toBe(0);
      yield* ticks;
      expect(m1.orders).toEqual([{ _tag: "Start", job: "busy", token: "tbusy", pool: "trusted" }]);
    }),
  );

  it.effect(
    "evaluates nothing: another agent that evaluates takes the evaluation, or the controller does",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const m1 = yield* connect(agents, {
          name: "m1",
          slots: 2,
          evaluates: true,
          refusing: floor,
        });

        // No agent that evaluates and admits is around, so the controller evaluates it at once.
        expect(
          yield* agents.run({ id: "alone", token: "ta" }, "x86_64-linux", { evaluation: true }),
        ).toBe(-2);

        const dev = yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          slots: 1,
          evaluates: true,
        });

        const evaluation = yield* Effect.forkChild(
          agents.run({ id: "eval", token: "te" }, "x86_64-linux", { evaluation: true }),
        );

        yield* ticks;
        expect(m1.orders).toEqual([]);
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "eval", token: "te", pool: "trusted", evaluation: true },
        ]);
        yield* agents.exited(auth("dev-hauke"), "eval", 0);
        expect(yield* Fiber.join(evaluation)).toBe(0);
      }),
  );
});

describe("an agent below its build disk floor", () => {
  const floor = "20.0 GiB free on /nix/store, below the 50.0 GiB floor";
  const drv = "/nix/store/00000000000000000000000000000000-check.drv";

  const name = "dev-hauke-tasks";
  const claim = { project: "fleet", run: 0, expected: 0, memory: 5500 };

  const startReserved = (agents: Agents.Agents["Service"], builds: Slots.Slots, label: string) =>
    Effect.gen(function* () {
      const reasons: string[] = [];
      const granted = Deferred.makeUnsafe<void>();
      const finish = Deferred.makeUnsafe<void>();

      const fiber = yield* Effect.forkChild(
        builds.with(
          claim,
          Effect.scoped(
            builds
              .aside(claim, (park, build) =>
                agents.hold(name, claim.memory, {
                  build,
                  label,
                  onWaiting: (reason) =>
                    Effect.andThen(
                      park,
                      Effect.sync(() => void reasons.push(reason)),
                    ),
                }),
              )
              .pipe(
                Effect.andThen(Deferred.succeed(granted, undefined)),
                Effect.andThen(Deferred.await(finish)),
              ),
          ),
        ),
      );

      return { fiber, granted, finish, reasons };
    });

  it.effect("a reserved Nix build waits for disk without tying up the host's memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name, builds: 2, memory: 8000, refusingBuilds: floor });
      const memory = Slots.hostGate({ live: () => ({ free: 3000, pressure: 0 }), each: 1000 });
      const builds = Slots.make({ capacity: 1, memory });
      const tasks = Slots.make({ capacity: 1, memory });

      const {
        fiber: drill,
        granted,
        finish,
        reasons,
      } = yield* startReserved(agents, builds, "drill");

      yield* ticks;
      expect(yield* Deferred.isDone(granted)).toBe(false);
      expect(reasons).toEqual([`${name} takes no builds: ${floor}`]);
      expect(agents.usage()[0]?.room).toBe(8000);
      expect(memory.reserved).toBe(0);
      expect(memory.admitted).toBe(0);

      const task = yield* Effect.forkChild(tasks.with({ ...claim, memory: 1000 }, Effect.never));
      yield* ticks;
      expect(tasks.usage().running).toBe(1);
      const queued = yield* Effect.forkChild(tasks.with({ ...claim, memory: 1000 }, Effect.never));
      yield* ticks;
      expect(tasks.usage().waiting).toBe(1);
      yield* agents.offer(auth(name), 1, null, null, null);
      yield* ticks;
      expect(yield* Deferred.isDone(granted)).toBe(false);
      yield* Fiber.interrupt(task);
      yield* ticks;
      // The gate hands the free memory to the recovered build before another agent report.
      expect(memory.reserved).toBe(5500);
      expect(tasks.usage().running).toBe(0);
      yield* agents.offer(auth(name), 2, null, null, null);
      yield* ticks;
      expect(yield* Deferred.isDone(granted)).toBe(true);
      expect(memory.reserved).toBe(5500);
      yield* agents.offer(auth(name), 1, null, null, floor);
      expect(agents.usage()[0]?.room).toBe(2500);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(drill);
      yield* ticks;
      expect(tasks.usage().running).toBe(1);
      yield* Fiber.interrupt(queued);
      expect(memory.reserved).toBe(0);
      expect(memory.admitted).toBe(0);

      const { fiber: cancelled } = yield* startReserved(agents, builds, "cancelled");
      yield* ticks;
      const other = yield* Effect.forkChild(tasks.with({ ...claim, memory: 1000 }, Effect.never));
      yield* ticks;
      yield* agents.offer(auth(name), 1, null, null, null);
      yield* ticks;
      expect(memory.reserved).toBe(1000);
      yield* Fiber.interrupt(cancelled);
      yield* Fiber.interrupt(other);
      expect(memory.reserved).toBe(0);
      expect(memory.admitted).toBe(0);
      expect(builds.usage().running).toBe(0);
    }),
  );

  it.effect("resumes only reserved builds above their lower floor while the host admits jobs", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const belowBoth =
        "10.0 GiB free on /nix/store, below the 50.0 GiB floor (and 15.0 GiB reserved floor)";

      const dev = yield* connect(agents, {
        name,
        platform: "x86_64-linux",
        slots: 2,
        builds: 2,
        memory: 8000,
        refusingBuilds: floor,
        allowsReservedBuilds: true,
      });

      // Ordinary builds are still refused in the mid-band.
      const ordinaryLog: Array<string> = [];

      const ordinary = yield* Effect.forkChild(
        agents.run({ id: "b-ord", token: "tb-ord" }, "x86_64-linux", {
          build: drv,
          onLog: (line) => Effect.sync(() => void ordinaryLog.push(line)),
        }),
      );

      yield* ticks;
      expect(dev.orders).toEqual([]);
      expect(agents.usage().find((a) => a.name === name)).toMatchObject({
        freeBuilds: 0,
        refusingBuilds: floor,
      });

      // Reserved build proceeds in the mid-band and holds its RAM.
      let liveFree = 20000;

      const memory = Slots.hostGate({
        live: () => ({ free: liveFree, pressure: 0 }),
        each: 1000,
      });

      const builds = Slots.make({ capacity: 2, memory });
      const tasks = Slots.make({ capacity: 1, memory });

      const first = yield* startReserved(agents, builds, "vm-1");
      yield* ticks;
      expect(yield* Deferred.isDone(first.granted)).toBe(true);
      expect(first.reasons).toEqual([]);
      expect(agents.usage()[0]?.room).toBe(2500);
      expect(memory.reserved).toBe(5500);

      // A second reserved build waits for agent RAM while mid-band, then drops to disk wait when space
      // falls below both floors (releasing controller RAM while the already-granted first build finishes).
      const second = yield* startReserved(agents, builds, "vm-2");
      yield* ticks;
      expect(yield* Deferred.isDone(second.granted)).toBe(false);
      expect(memory.reserved).toBe(11000);

      yield* agents.offer(auth(name), 2, null, null, belowBoth, false);
      yield* ticks;
      expect(second.reasons.at(-1)).toBe(`${name} takes no builds: ${belowBoth}`);
      // First build still holds its 5500 on controller and agent; second build released controller and agent RAM.
      expect(agents.usage()[0]?.room).toBe(2500);
      expect(memory.reserved).toBe(5500);

      // First build finishes; second still stays in disk wait because disk is below both floors.
      yield* Deferred.succeed(first.finish, undefined);
      yield* Fiber.join(first.fiber);
      yield* ticks;
      expect(yield* Deferred.isDone(second.granted)).toBe(false);
      expect(memory.reserved).toBe(0);
      expect(memory.admitted).toBe(0);
      expect(agents.usage()[0]?.room).toBe(8000);

      // Controller task runs while second build is in disk wait, plus a queued task behind it.
      liveFree = 3000;

      const runningTask = yield* Effect.forkChild(
        tasks.with({ ...claim, memory: 1000 }, Effect.never),
      );

      yield* ticks;
      expect(tasks.usage().running).toBe(1);

      const queuedTask = yield* Effect.forkChild(
        tasks.with({ ...claim, memory: 1000 }, Effect.never),
      );

      yield* ticks;
      expect(tasks.usage().waiting).toBe(1);

      // Recovery to mid-band without changing general refusal state (refusingBuilds remains non-null,
      // even with the exact same string): wakes reserved build without starting or logging ordinary builds.
      yield* agents.offer(auth(name), 2, null, null, belowBoth, true);
      yield* ticks;
      expect(ordinaryLog).toEqual([]);
      expect(dev.orders).toEqual([]);
      expect(yield* Deferred.isDone(second.granted)).toBe(false);
      expect(second.reasons.at(-1)).toBe("room on the controller after the build disk wait");

      // If space drops back below both during controller RAM recovery, vm-2 returns to disk wait.
      yield* agents.offer(auth(name), 2, null, null, belowBoth, false);
      yield* ticks;
      expect(second.reasons.at(-1)).toBe(`${name} takes no builds: ${belowBoth}`);
      expect(memory.recovering.size).toBe(0);

      // Space recovers to mid-band again; finishing runningTask hands the next memory opening to vm-2.
      yield* agents.offer(auth(name), 2, null, null, floor, true);
      yield* ticks;
      expect(yield* Deferred.isDone(second.granted)).toBe(false);
      yield* Fiber.interrupt(runningTask);
      yield* ticks;
      expect(memory.reserved).toBe(5500);
      expect(tasks.usage().running).toBe(0);
      // Next wakeCheck grants vm-2 while ordinary builds remain refused.
      yield* later("15 seconds");
      expect(yield* Deferred.isDone(second.granted)).toBe(true);
      expect(dev.orders).toEqual([]);
      expect(ordinaryLog).toEqual([]);

      yield* Deferred.succeed(second.finish, undefined);
      yield* Fiber.join(second.fiber);
      yield* ticks;
      expect(tasks.usage().running).toBe(1);
      yield* Fiber.interrupt(queuedTask);

      // Task refusal (refusing !== null) is never overridden even if allowsReservedBuilds is sent true.
      yield* agents.offer(auth(name), 0, null, "AC power unavailable", floor, true);
      yield* ticks;
      const third = yield* startReserved(agents, builds, "vm-3");
      yield* ticks;
      expect(yield* Deferred.isDone(third.granted)).toBe(false);
      expect(third.reasons).toEqual([`${name} takes no builds: ${floor}`]);
      expect(memory.reserved).toBe(0);
      expect(agents.usage()[0]).toMatchObject({ free: 0, freeBuilds: 0 });

      // Once task refusal clears while still mid-band, vm-3 proceeds while ordinary builds still wait.
      yield* agents.offer(auth(name), 2, null, null, floor, true);
      yield* ticks;
      expect(yield* Deferred.isDone(third.granted)).toBe(true);
      expect(dev.orders).toEqual([]);

      yield* Deferred.succeed(third.finish, undefined);
      yield* Fiber.join(third.fiber);
      yield* Fiber.interrupt(ordinary);
    }),
  );

  it.effect(
    "skips new builds while normal jobs, evaluations and deploys continue, and preserves default preference without a floor",
    () =>
      Effect.gen(function* () {
        // Without a build disk floor, default portableOnly preference stays unchanged.
        const defaults = Agents.make("key", 1);

        const defaultDev = yield* connect(defaults, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 2,
          portableOnly: true,
          builds: 2,
        });

        const defaultTower = yield* connect(defaults, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 2,
          builds: 2,
        });

        yield* Effect.forkChild(
          defaults.run({ id: "b0", token: "tb0" }, "x86_64-linux", { build: drv }),
        );
        yield* ticks;
        expect(defaultDev.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["b0"]);
        expect(defaultTower.orders).toEqual([]);

        // With dev-hauke-tasks below its build disk floor, tower takes the build while dev-hauke-tasks
        // keeps taking tasks, evaluations and its host's deploys.
        const agents = Agents.make("key", 1, [], null, { "dev-hauke": "dev-hauke-tasks" });

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 2,
          portableOnly: true,
          evaluates: true,
          builds: 2,
          deploys: "dev-hauke",
          refusingBuilds: floor,
        });

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 2,
          builds: 2,
        });

        expect(agents.usage().find((a) => a.name === "dev-hauke-tasks")).toMatchObject({
          free: 2,
          builds: 2,
          freeBuilds: 0,
          refusing: null,
          refusingBuilds: floor,
        });

        const buildJob = yield* Effect.forkChild(
          agents.run({ id: "b1", token: "tb1" }, "x86_64-linux", { build: drv }),
        );

        const taskJob = yield* Effect.forkChild(
          agents.run({ id: "t1", token: "tt1" }, "aarch64-linux", { also: ["x86_64-linux"] }),
        );

        const evalJob = yield* Effect.forkChild(
          agents.run({ id: "e1", token: "te1" }, "aarch64-linux", { evaluation: true }),
        );

        const deployJob = yield* Effect.forkChild(
          agents.run({ id: "d1", token: "td1" }, "x86_64-linux", { host: "dev-hauke" }),
        );

        yield* ticks;
        expect(tower.orders).toEqual([
          { _tag: "Start", job: "b1", token: "tb1", pool: "trusted", build: drv },
        ]);
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "t1", token: "tt1", pool: "trusted" },
          { _tag: "Start", job: "e1", token: "te1", pool: "trusted", evaluation: true },
          { _tag: "Start", job: "d1", token: "td1", pool: "trusted", deploy: true },
        ]);

        yield* agents.exited(auth("tower"), "b1", 0);
        yield* agents.exited(auth("dev-hauke-tasks"), "t1", 0);
        yield* agents.exited(auth("dev-hauke-tasks"), "e1", 0);
        yield* agents.exited(auth("dev-hauke-tasks"), "d1", 0);
        expect(yield* Fiber.join(buildJob)).toBe(0);
        expect(yield* Fiber.join(taskJob)).toBe(0);
        expect(yield* Fiber.join(evalJob)).toBe(0);
        expect(yield* Fiber.join(deployJob)).toBe(0);
      }),
  );

  describe("that prefers an agent", () => {
    /** Both hosts' agents as fleet has them, with the builds that hold their slots. */
    const hosts = (
      tower: {
        busy?: number;
        refusingBuilds?: string;
        refusing?: string;
        compatibility?: number;
      } | null,
    ) =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const on = { platform: "x86_64-linux", slots: 2, builds: 2 };
        const { busy = 0, ...rest } = tower ?? {};

        const preferred =
          tower === null ? null : yield* connect(agents, { ...on, name: "tower", ...rest });

        for (let i = 0; i < busy; i++)
          yield* Effect.forkChild(
            agents.run({ id: `busy-${i}`, token: "t" }, "x86_64-linux", { build: drv }),
          );

        yield* ticks;
        const dev = yield* connect(agents, { ...on, name: "dev-hauke-tasks", portableOnly: true });
        const reasons: Array<string> = [];

        const ask = (wait = true) =>
          Effect.forkChild(
            agents.run({ id: "system", token: "t" }, "x86_64-linux", {
              build: drv,
              prefer: ["tower"],
              wait,
              onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
            }),
          ).pipe(Effect.andThen(ticks));

        const started = (a: { readonly orders: ReadonlyArray<AgentOrder> } | null) =>
          (a?.orders ?? []).flatMap((o) => (o._tag === "Start" ? [o.job] : []));

        return {
          agents,
          ask,
          leaves: Effect.suspend(() => Fiber.interrupt(preferred!.fiber)).pipe(
            Effect.andThen(ticks),
          ),
          reasons,
          tower: () => started(preferred),
          dev: () => started(dev),
        };
      });

    it.effect("goes there while it has a free build slot", () =>
      Effect.gen(function* () {
        const h = yield* hosts({});
        yield* h.ask();
        expect([h.tower(), h.dev()]).toEqual([["system"], []]);
      }),
    );

    it.effect(
      "goes to another at once while it is away, refuses builds or has another version",
      () =>
        Effect.gen(function* () {
          for (const tower of [
            null,
            { refusingBuilds: floor },
            { refusing: floor },
            { compatibility: 2 },
          ]) {
            const h = yield* hosts(tower);
            yield* h.ask();
            expect([h.tower(), h.dev()]).toEqual([[], ["system"]]);
          }
        }),
    );

    it.effect("waits for one of its slots, and says so", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        yield* h.ask();
        yield* later("29 minutes");
        expect(h.dev()).toEqual([]);
        expect(h.reasons).toEqual([
          "an agent of x86_64-linux that builds to take it, for its first 30 minutes tower",
        ]);

        yield* h.agents.exited(auth("tower"), "busy-0", 0);
        yield* ticks;
        expect([h.tower(), h.dev()]).toEqual([["busy-0", "busy-1", "system"], []]);
      }),
    );

    it.effect("goes to another at once when that agent leaves meanwhile", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        yield* h.ask();
        expect(h.dev()).toEqual([]);
        yield* h.leaves;
        expect(h.dev()).toEqual(["system"]);
      }),
    );

    it.effect("leaves the others' build slots to other builds while it waits", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        yield* h.ask();
        yield* Effect.forkChild(
          h.agents.run({ id: "later", token: "t" }, "x86_64-linux", { build: drv }),
        );
        yield* ticks;
        expect(h.dev()).toEqual(["later"]);
      }),
    );

    it.effect("says what it waits for once any may take it and none has a slot", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });

        for (const id of ["a", "b"])
          yield* Effect.forkChild(h.agents.run({ id, token: "t" }, "x86_64-linux", { build: drv }));
        yield* ticks;
        yield* h.ask();
        yield* later("30 minutes");
        expect(h.reasons).toEqual([
          "an agent of x86_64-linux that builds to take it, for its first 30 minutes tower",
          "an agent of x86_64-linux that builds to take it",
        ]);
      }),
    );

    it.effect("keeps the newer reason when an older one was still being logged", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        const logged = yield* Deferred.make<void>();
        const reasons: Array<string> = [];

        for (const id of ["a", "b"])
          yield* Effect.forkChild(h.agents.run({ id, token: "t" }, "x86_64-linux", { build: drv }));
        yield* ticks;
        yield* Effect.forkChild(
          h.agents.run({ id: "system", token: "t" }, "x86_64-linux", {
            build: drv,
            prefer: ["tower"],
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
            onLog: () => Deferred.await(logged),
          }),
        );
        yield* later("1799 seconds");
        // Its log line waits while the 30 minutes end.
        yield* Effect.forkChild(h.agents.offer(auth("dev-hauke-tasks"), 2, null, null, floor));
        yield* later("1 second");
        yield* Deferred.succeed(logged, undefined);
        yield* ticks;
        expect(reasons.at(-1)).toBe(
          `an agent of x86_64-linux that builds to take it; dev-hauke-tasks takes no builds: ${floor}`,
        );
      }),
    );

    it.effect("cancelled while its time runs out, holds no build slot", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });

        const fiber = yield* Effect.forkChild(
          h.agents.run({ id: "gone", token: "t" }, "x86_64-linux", {
            build: drv,
            prefer: ["tower"],
          }),
        );

        yield* ticks;
        yield* Fiber.interrupt(fiber);
        yield* later("30 minutes");
        expect(h.dev()).toEqual([]);
        expect(h.agents.usage().find((a) => a.name === "dev-hauke-tasks")).toMatchObject({
          freeBuilds: 2,
        });
      }),
    );

    it.effect("goes to another once those stayed taken for 30 minutes", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        yield* h.ask();
        yield* later("1799 seconds");
        expect(h.dev()).toEqual([]);
        yield* later("1 second");
        expect([h.tower(), h.dev()]).toEqual([["busy-0", "busy-1"], ["system"]]);
      }),
    );

    it.effect("waits no longer for one that comes back with its slots taken meanwhile", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const on = { platform: "x86_64-linux", builds: 1 };

        const run = (id: string, prefer: ReadonlyArray<string> = []) =>
          Effect.forkChild(
            agents.run({ id, token: "t" }, "x86_64-linux", { build: drv, prefer }),
          ).pipe(Effect.andThen(ticks));

        const tower = yield* connect(agents, { ...on, name: "tower" });
        yield* run("on-tower");
        const dev = yield* connect(agents, { ...on, name: "dev-hauke-tasks" });
        yield* run("on-dev");
        yield* Fiber.interrupt(tower.fiber);
        yield* run("system", ["tower"]);
        yield* connect(agents, { ...on, name: "tower", running: ["on-tower"] });
        yield* agents.exited(auth("dev-hauke-tasks"), "on-dev", 0);
        yield* later("1799 seconds");
        const started = () => dev.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));
        expect(started()).toEqual(["on-dev"]);
        yield* later("1 second");
        expect(started()).toEqual(["on-dev", "system"]);
      }),
    );

    it.effect("goes to another at once when it wouldn't wait for an agent at all", () =>
      Effect.gen(function* () {
        const h = yield* hosts({ busy: 2 });
        yield* h.ask(false);
        expect(h.dev()).toEqual(["system"]);
      }),
    );
  });

  it.effect("wakes an eligible sleeper builder to take the build", () =>
    Effect.gen(function* () {
      const { agents, woken } = sleeping(Effect.void);
      const reasons: Array<string> = [];

      const dev = yield* connect(agents, {
        name: "dev-hauke-tasks",
        platform: "x86_64-linux",
        slots: 2,
        portableOnly: true,
        builds: 2,
        refusingBuilds: floor,
      });

      const buildJob = yield* Effect.forkChild(
        agents.run({ id: "b1", token: "tb1" }, "x86_64-linux", {
          build: drv,
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        }),
      );

      yield* ticks;
      expect(dev.orders).toEqual([]);
      expect(woken.count).toBe(1);
      expect(reasons.at(-1)).toBe(
        `an agent of x86_64-linux that builds to take it; waking tower; dev-hauke-tasks takes no builds: ${floor}`,
      );

      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 2,
        builds: 2,
      });

      expect(tower.orders).toEqual([
        { _tag: "Start", job: "b1", token: "tb1", pool: "trusted", build: drv },
      ]);
      yield* agents.exited(auth("tower"), "b1", 0);
      expect(yield* Fiber.join(buildJob)).toBe(0);
    }),
  );

  it.effect(
    "waits visibly instead of abandoning when all builders are below their floor, and recovers when space returns",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const towerFloor = "15.0 GiB free on /nix/store, below the 50.0 GiB floor";
        const reasons: Array<string> = [];
        const log: Array<string> = [];

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 2,
          portableOnly: true,
          builds: 2,
          refusingBuilds: floor,
        });

        yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 2,
          builds: 2,
          refusingBuilds: towerFloor,
        });

        const buildJob = yield* Effect.forkChild(
          agents.run({ id: "b1", token: "tb1" }, "x86_64-linux", {
            build: drv,
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
            onLog: (line) => Effect.sync(() => void log.push(line)),
          }),
        );

        yield* ticks;
        yield* later("10 minutes");
        // Still waiting rather than returning -2 to fall back to the controller.
        expect(buildJob.pollUnsafe()).toBeUndefined();
        expect(reasons.at(-1)).toBe(
          `an agent of x86_64-linux that builds to take it; dev-hauke-tasks takes no builds: ${floor}; tower takes no builds: ${towerFloor}`,
        );

        // Fluctuating free space while staying below the floor updates usage without spamming logs.
        const updatedFloor = "14.5 GiB free on /nix/store, below the 50.0 GiB floor";
        yield* agents.offer(auth("tower"), 2, null, null, updatedFloor);
        yield* ticks;
        expect(log).toEqual([]);
        expect(agents.usage().find((a) => a.name === "tower")?.refusingBuilds).toBe(updatedFloor);

        // Once space returns on dev-hauke-tasks, the waiting build starts there.
        yield* agents.offer(auth("dev-hauke-tasks"), 2, null, null, null);
        yield* ticks;
        expect(log).toEqual(["dev-hauke-tasks takes builds again"]);
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "b1", token: "tb1", pool: "trusted", build: drv },
        ]);
        expect(agents.usage().find((a) => a.name === "dev-hauke-tasks")).toMatchObject({
          freeBuilds: 1,
          refusingBuilds: null,
        });

        yield* agents.exited(auth("dev-hauke-tasks"), "b1", 0);
        expect(yield* Fiber.join(buildJob)).toBe(0);
      }),
  );

  it.effect(
    "lets a running build finish when space drops mid-flight, skips new builds, and resumes on recovery",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const reasons: Array<string> = [];
        const log: Array<string> = [];

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 2,
          builds: 2,
        });

        const running = yield* Effect.forkChild(
          agents.run({ id: "b1", token: "tb1" }, "x86_64-linux", { build: drv }),
        );

        yield* ticks;
        expect(dev.orders).toEqual([
          { _tag: "Start", job: "b1", token: "tb1", pool: "trusted", build: drv },
        ]);

        // Space drops below the floor: b1 keeps running, b2 waits visibly even though 1 build slot is free.
        yield* agents.offer(auth("dev-hauke-tasks"), 2, null, null, floor);

        const queued = yield* Effect.forkChild(
          agents.run({ id: "b2", token: "tb2" }, "x86_64-linux", {
            build: drv,
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
            onLog: (line) => Effect.sync(() => void log.push(line)),
          }),
        );

        yield* ticks;
        expect(dev.orders).toHaveLength(1);
        expect(reasons.at(-1)).toBe(
          `an agent of x86_64-linux that builds to take it; dev-hauke-tasks takes no builds: ${floor}`,
        );

        // Finishing b1 does not start b2 while space is still low.
        yield* agents.exited(auth("dev-hauke-tasks"), "b1", 0);
        expect(yield* Fiber.join(running)).toBe(0);
        yield* ticks;
        expect(dev.orders).toHaveLength(1);

        // Space returns and b2 starts immediately.
        yield* agents.offer(auth("dev-hauke-tasks"), 2, null, null, null);
        yield* ticks;
        expect(log).toContain("dev-hauke-tasks takes builds again");
        expect(dev.orders.slice(1)).toEqual([
          { _tag: "Start", job: "b2", token: "tb2", pool: "trusted", build: drv },
        ]);
        yield* agents.exited(auth("dev-hauke-tasks"), "b2", 0);
        expect(yield* Fiber.join(queued)).toBe(0);
      }),
  );
});

describe("an agent with memory", () => {
  const GiB = 1024 ** 3;

  it.effect("takes jobs while their expected peaks fit beside the running ones", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { slots: 4, memory: 10 * GiB, each: 2.5 * GiB });

      const big = (id: string) =>
        Effect.forkChild(agents.run({ id, token: id }, "aarch64-darwin", { memory: 4.5 * GiB }));

      yield* big("a");
      yield* big("b");
      yield* ticks;
      // 9 GiB of 10 are reserved: a third large job waits, though a slot is free.
      const third = yield* big("c");
      yield* ticks;
      expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["a", "b"]);
      // The agent keeps its room for the waiting one (`drainFor`).
      expect(agents.usage()[0]).toMatchObject({ free: 2, room: 0 });

      // So a small one that queued after it waits too, though it would fit into the gigabyte that is left:
      // a stream of such jobs could keep the large one waiting for good.
      yield* Effect.forkChild(
        agents.run({ id: "d", token: "d" }, "aarch64-darwin", { memory: 0.8 * GiB }),
      );
      yield* ticks;
      expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["a", "b"]);

      // Once one large job exits, the waiting one takes its room, and the small one the gigabyte left.
      yield* agents.exited(auth("mac-a"), "a", 0);
      yield* ticks;
      expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
        "a",
        "b",
        "c",
        "d",
      ]);
      yield* Fiber.interrupt(third);
    }),
  );

  it.effect(
    "reserves `each` for a job of a step without a recorded peak, and at most all of it",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { slots: 4, memory: 5 * GiB, each: 2.5 * GiB });
        yield* Effect.forkChild(agents.run({ id: "a", token: "a" }, "aarch64-darwin"));
        yield* Effect.forkChild(agents.run({ id: "b", token: "b" }, "aarch64-darwin"));
        yield* ticks;
        expect(agents.usage()[0]).toMatchObject({ room: 0 });
        yield* agents.exited(auth("mac-a"), "a", 0);
        yield* agents.exited(auth("mac-a"), "b", 0);
        // A job expected to hold more than the agent's memory runs there alone.
        yield* Effect.forkChild(
          agents.run({ id: "c", token: "c" }, "aarch64-darwin", { memory: 6 * GiB }),
        );
        yield* ticks;
        yield* Effect.forkChild(
          agents.run({ id: "d", token: "d" }, "aarch64-darwin", { memory: 0.1 * GiB }),
        );
        yield* ticks;
        expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
          "a",
          "b",
          "c",
        ]);
      }),
  );

  it.effect(
    "takes waiting jobs as the controller's pools would: a project with fewer jobs running first, then the shortest",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const tasks = yield* connect(agents, { name: "tasks", slots: 2, platform: "x86_64-linux" });

        const job = (id: string, project: string, expected: number, run: number) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "x86_64-linux", {
              rank: { project, expected, run },
            }),
          );

        const started = () => tasks.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));
        yield* job("shard-1", "t3code", 5 * 60_000, 1);
        yield* job("shard-2", "t3code", 5 * 60_000, 1);
        yield* job("shard-3", "t3code", 5 * 60_000, 2);
        yield* job("shard-4", "t3code", 5 * 60_000, 2);
        yield* ticks;
        yield* later("10 minutes");
        yield* job("fmt", "studienbuch", 5_000, 3);
        yield* job("test", "studienbuch", 60_000, 3);
        yield* ticks;
        expect(started()).toEqual(["shard-1", "shard-2"]);

        // The shards waited longer, but t3code holds both slots while studienbuch holds none.
        yield* agents.exited(auth("tasks"), "shard-1", 0);
        yield* ticks;
        expect(started()).toEqual(["shard-1", "shard-2", "fmt"]);

        // t3code still runs a shard and studienbuch nothing.
        yield* agents.exited(auth("tasks"), "fmt", 0);
        yield* ticks;
        expect(started()).toEqual(["shard-1", "shard-2", "fmt", "test"]);
      }),
  );

  describe("a default branch's push", () => {
    /** An agent with one slot, which a pull request's step takes, and what it started so far. */
    const oneSlot = Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { name: "tasks", slots: 1, platform: "x86_64-linux" });

      const job = (
        id: string,
        rank: Partial<Pick<Slots.Rank, "main" | "critical" | "head" | "release">> = {},
      ) =>
        Effect.forkChild(
          agents.run({ id, token: id }, "x86_64-linux", {
            rank: { project: "app", expected: 60_000, run: 0, ...rank },
          }),
        ).pipe(Effect.andThen(ticks));

      yield* job("running");

      return {
        agent,
        agents,
        job,
        started: () => agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : [])),
        ends: (id: string) => agents.exited(auth("tasks"), id, 0).pipe(Effect.andThen(ticks)),
      };
    });

    it.effect("goes before pull requests' older steps, those a deploy needs first", () =>
      Effect.gen(function* () {
        const { agent, job, started, ends } = yield* oneSlot;
        yield* job("pr");
        yield* job("preview", { critical: true });
        // 25 Dec: every pull request's step was overdue, so a push's waited behind all of them for 90 minutes.
        yield* later("90 minutes");
        yield* job("checks", { main: true });
        yield* job("build", { main: true, critical: true });
        // It takes no slot that a pull request's step holds.
        expect(agent.orders.map((o) => o._tag)).toEqual(["Start"]);

        for (const id of ["running", "build", "checks", "pr"]) yield* ends(id);
        expect(started()).toEqual(["running", "build", "checks", "pr", "preview"]);
      }),
    );

    it.effect(
      "goes after a release check's steps, but for those a deploy needs, which go level with them",
      () =>
        Effect.gen(function* () {
          const { job, started, ends } = yield* oneSlot;
          const release = { release: () => true };
          yield* job("train", { head: () => true });
          yield* job("checks", { main: true });
          yield* later("10 minutes");
          yield* job("release-1", release);
          yield* job("release-2", release);
          yield* later("10 minutes");
          yield* job("build", { main: true, critical: true });

          for (const id of ["running", "release-1", "release-2", "build", "checks"])
            yield* ends(id);
          expect(started()).toEqual([
            "running",
            "release-1",
            "release-2",
            "build",
            "checks",
            "train",
          ]);
        }),
    );

    it.effect("gets the next free room, not an older evaluation of a pull request", () =>
      Effect.gen(function* () {
        const GiB = 1024 ** 3;
        const agents = Agents.make("key", 1);

        const agent = yield* connect(agents, {
          name: "tasks",
          platform: "x86_64-linux",
          slots: 3,
          evaluates: true,
          evaluations: 1,
          memory: 4 * GiB,
        });

        const job = (id: string, memory: number, main: boolean, evaluation = false) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "x86_64-linux", {
              evaluation,
              memory,
              rank: { project: "app", expected: 60_000, run: 0, main },
            }),
          ).pipe(Effect.andThen(ticks));

        const ends = (id: string) =>
          agents.exited(auth("tasks"), id, 0).pipe(Effect.andThen(ticks));

        const started = () => agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

        yield* job("a", 2 * GiB, false);
        yield* job("b", 2 * GiB, false);
        yield* job("evaluation", 2 * GiB, false, true);
        yield* later("30 minutes");
        yield* job("checks", 3 * GiB, true);

        // The evaluation would fit now, and the push's step keeps that room until it has enough.
        yield* ends("a");
        expect(started()).toEqual(["a", "b"]);
        yield* ends("b");
        expect(started()).toEqual(["a", "b", "checks"]);
        yield* ends("checks");
        expect(started()).toEqual(["a", "b", "checks", "evaluation"]);
      }),
    );

    it.effect("keeps room on its agent, whatever another agent keeps room for", () =>
      Effect.gen(function* () {
        const GiB = 1024 ** 3;
        const agents = Agents.make("key", 1);
        const room = { slots: 4, memory: 5 * GiB };
        const arm = yield* connect(agents, { name: "arm", platform: "aarch64-linux", ...room });
        const tower = yield* connect(agents, { name: "tower", platform: "x86_64-linux", ...room });

        const job = (id: string, platform: string, memory: number, main = false) =>
          Effect.forkChild(
            agents.run({ id, token: id }, platform, {
              memory,
              rank: { project: "app", expected: 60_000, run: 0, main },
            }),
          ).pipe(Effect.andThen(ticks));

        yield* job("busy-arm", "aarch64-linux", 2 * GiB);
        yield* job("busy-tower", "x86_64-linux", 2 * GiB);
        yield* job("checks", "aarch64-linux", 4 * GiB, true);
        yield* job("export", "x86_64-linux", 4.3 * GiB, true);

        const kept = (yield* agents.reservations).map((r) => [r.agent, r.drain?.job]);
        expect(kept).toEqual([
          ["arm", "checks"],
          ["tower", "export"],
        ]);

        // 25 Dec: such small steps kept coming, and passed one of 4.3 GiB for over an hour.
        for (const id of ["small-1", "small-2"]) yield* job(id, "x86_64-linux", 1 * GiB);
        expect(tower.orders).toHaveLength(1);

        yield* agents.exited(auth("tower"), "busy-tower", 0);
        yield* ticks;
        expect(tower.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
          "busy-tower",
          "export",
        ]);
        expect(arm.orders).toHaveLength(1);
      }),
    );

    it.effect(
      "keeps room on another agent of its kind once one keeps room for a job before it",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);

          for (const name of ["one", "two"])
            yield* connect(agents, { name, slots: 4, memory: 5 * GiB });

          const job = (id: string, memory: number, main = false) =>
            Effect.forkChild(
              agents.run({ id, token: id }, "aarch64-darwin", {
                memory,
                rank: { project: "app", expected: 60_000, run: 0, main },
              }),
            ).pipe(Effect.andThen(ticks));

          for (const id of ["busy-1", "busy-2"]) yield* job(id, 3 * GiB);

          for (const id of ["push-1", "push-2"]) yield* job(id, 4 * GiB, true);

          expect((yield* agents.reservations).map((r) => r.drain?.job)).toEqual([
            "push-1",
            "push-2",
          ]);
        }),
    );

    it.effect(
      "keeps room for the jobs the next free room goes to, with an older step before them",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const linux = { platform: "x86_64-linux", slots: 4 };
          const arm = { platform: "aarch64-linux", slots: 4 };
          yield* connect(agents, { name: "arm", ...arm, memory: 5 * GiB });
          yield* connect(agents, { name: "tower", ...linux, memory: 6 * GiB });
          yield* connect(agents, { name: "small", ...linux, memory: 4 * GiB });

          const job = (id: string, platform: string, memory: number, expected = 1, main = true) =>
            Effect.forkChild(
              agents.run({ id, token: id }, platform, {
                memory,
                rank: { project: "app", expected: expected * 60_000, run: 0, main },
              }),
            ).pipe(Effect.andThen(ticks));

          yield* job("busy-arm", arm.platform, 2 * GiB, 1, false);
          yield* job("busy-tower", linux.platform, 4.5 * GiB, 1, false);
          yield* job("busy-small", linux.platform, 2 * GiB, 1, false);
          yield* job("pr", arm.platform, 4 * GiB, 1, false);
          yield* later("100 minutes");
          yield* job("checks", arm.platform, 4 * GiB);
          yield* later("20 minutes");
          yield* job("early", linux.platform, 5 * GiB, 200);
          yield* later("2 hours");
          yield* job("late", linux.platform, 3 * GiB);

          // `late` queued more than three hours after `pr`, so `early` goes before it, though `late` is shorter.
          expect((yield* agents.reservations).map((r) => [r.agent, r.drain?.job])).toEqual([
            ["arm", "checks"],
            ["tower", "early"],
            ["small", "late"],
          ]);
        }),
    );

    it.effect.each(["build", "host"])(
      "isn't held back by a newer push's %s job, which takes no slot",
      (kind) =>
        Effect.gen(function* () {
          const { agent, agents, job, started, ends } = yield* oneSlot;
          yield* connect(agents, { name: "mac", builds: 1 });
          yield* job("pr");
          yield* later("1 hour");
          yield* job("checks", { main: true });
          yield* later("3 hours");

          for (const id of ["build-1", "build-2"])
            yield* Effect.forkChild(
              agents.run({ id, token: id }, "aarch64-darwin", {
                ...(kind === "host"
                  ? { host: "away" }
                  : { build: `/nix/store/${"a".repeat(32)}-${id}.drv` }),
                rank: { project: "app", expected: 1, run: 0, main: true, critical: true },
              }),
            );

          yield* ticks;
          yield* ends("running");
          expect(started()).toEqual(["running", "checks"]);
          expect(agent.orders).toHaveLength(2);
        }),
    );

    it.effect("has builds that a newer push's waiting deploy doesn't hold back", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const mac = yield* connect(agents, { name: "mac", builds: 1 });

        const build = (id: string, main: boolean) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "aarch64-darwin", {
              build: `/nix/store/${"a".repeat(32)}-${id}.drv`,
              rank: { project: "app", expected: 1, run: 0, main },
            }),
          ).pipe(Effect.andThen(ticks));

        yield* build("running", false);
        yield* build("pr", false);
        yield* later("1 hour");
        yield* build("push", true);
        yield* later("3 hours");

        yield* Effect.forkChild(
          agents.run({ id: "deploy", token: "deploy" }, "aarch64-darwin", {
            host: "away",
            rank: { project: "app", expected: 1, run: 0, main: true, critical: true },
          }),
        );

        yield* ticks;
        yield* agents.exited(auth("mac"), "running", 0);
        yield* ticks;
        expect(mac.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []))).toEqual([
          "running",
          "push",
        ]);
      }),
    );

    it.effect("goes after a pull request's step that queued more than three hours before it", () =>
      Effect.gen(function* () {
        const { job, started, ends } = yield* oneSlot;
        yield* job("pr");
        let last = "running";

        // A push every half hour, each with a step that runs as long.
        for (let push = 1; push <= 8; push++) {
          yield* job(`push-${push}`, { main: true, critical: true });
          yield* later("30 minutes");
          yield* ends(last);
          last = started().at(-1)!;
        }

        expect(started()).toEqual([
          "running",
          ...[1, 2, 3, 4, 5, 6, 7].map((push) => `push-${push}`),
          "pr",
        ]);
      }),
    );
  });

  it.effect("goes to the agent the job prefers first", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const a = yield* connect(agents, { name: "a", slots: 2 });
      const b = yield* connect(agents, { name: "b", slots: 2 });
      yield* Effect.forkChild(
        agents.run({ id: "j", token: "j" }, "aarch64-darwin", { prefer: ["b"] }),
      );
      yield* ticks;
      expect(a.orders).toEqual([]);
      expect(b.orders.map((o) => o._tag)).toEqual(["Start"]);
    }),
  );

  it.effect(
    "an agent with room for the whole job goes before a preferred one it would run on alone",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const small = yield* connect(agents, { name: "small", slots: 2, memory: 4 * GiB });
        const large = yield* connect(agents, { name: "large", slots: 2, memory: 10 * GiB });
        yield* Effect.forkChild(
          agents.run({ id: "j", token: "j" }, "aarch64-darwin", {
            memory: 6 * GiB,
            prefer: ["small"],
          }),
        );
        yield* ticks;
        expect(small.orders).toEqual([]);
        expect(large.orders.map((o) => o._tag)).toEqual(["Start"]);
      }),
  );

  it.effect("runs evaluations beside its slots, as many as it says, and none in them", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const dev = yield* connect(agents, {
        name: "dev",
        platform: "x86_64-linux",
        evaluates: true,
        slots: 1,
        evaluations: 2,
        memory: 32 * GiB,
      });

      const run = (id: string, evaluation: boolean) =>
        Effect.forkChild(
          agents.run({ id, token: id }, "x86_64-linux", { evaluation, memory: 1 * GiB }),
        ).pipe(Effect.andThen(ticks));

      const started = () => dev.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

      for (const id of ["e1", "e2", "e3"]) yield* run(id, true);
      yield* run("t1", false);
      yield* run("t2", false);
      expect(started()).toEqual(["e1", "e2", "t1"]);
      expect(agents.usage().find((a) => a.name === "dev")?.free).toBe(0);
      expect(yield* agents.reservations).toMatchObject([
        { agent: "dev", slots: { taken: 1, of: 1 }, evaluations: { taken: 2, of: 2 } },
      ]);

      // A slot that frees goes to a task, though an evaluation waits, and an evaluation's to it.
      yield* agents.exited(auth("dev"), "t1", 0);
      yield* ticks;
      expect(started()).toEqual(["e1", "e2", "t1", "t2"]);
      yield* agents.exited(auth("dev"), "e1", 0);
      yield* ticks;
      expect(started()).toEqual(["e1", "e2", "t1", "t2", "e3"]);
    }),
  );

  it.effect("offers no evaluation slots without slots, and counts none as a job in its slots", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const on = { platform: "x86_64-linux", evaluates: true, evaluations: 2 };
      const shut = yield* connect(agents, { ...on, name: "shut", slots: 0 });

      const run = (id: string) =>
        Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", { evaluation: true })).pipe(
          Effect.andThen(ticks),
        );

      yield* run("e1");
      expect(shut.orders).toEqual([]);
      const dev = yield* connect(agents, { ...on, name: "dev", slots: 4 });
      expect(dev.orders).toHaveLength(1);
      expect(agents.usage().find((a) => a.name === "dev")).toMatchObject({ running: 0, free: 4 });
      // One that offers no slots still counts right.
      yield* connect(agents, { ...on, name: "gate", slots: 0, memory: GiB });
      expect((yield* agents.reservations).find((r) => r.agent === "gate")).toMatchObject({
        slots: { taken: 0, of: 0 },
        evaluations: { taken: 0, of: 2 },
      });
      // An agent that doesn't evaluate has none.
      yield* connect(agents, { ...on, name: "other", evaluates: false, slots: 1, memory: GiB });
      expect((yield* agents.reservations).find((r) => r.agent === "other")?.evaluations).toBeNull();
    }),
  );

  it.effect(
    "names the agents a job waits for through a short absence, and says when none is left",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // Without `memory`, as m1's.
        const mac = yield* connect(agents, { name: "m1", slots: 1 });
        const reasons: Array<string> = [];
        yield* Effect.forkChild(agents.run({ id: "busy", token: "b" }, "aarch64-darwin", {}));
        yield* ticks;
        yield* Effect.forkChild(
          agents.run({ id: "job", token: "j" }, "aarch64-darwin", {
            memory: 2 * GiB,
            onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
          }),
        );
        yield* ticks;
        yield* Fiber.interrupt(mac.fiber);
        yield* later("1 minute");
        expect(reasons).toEqual(["a slot of m1 with room for its 2.0 GiB"]);
        yield* later("5 minutes");
        expect(reasons.slice(1)).toEqual([
          "an agent of aarch64-darwin with room for its 2.0 GiB to take it; m1 is away",
        ]);

        // One that refuses jobs says why through a short absence too, and nothing is told twice.
        const m2 = yield* connect(agents, { name: "m2", slots: 1, refusing: "overheated" });
        yield* later("1 minute");
        const told = reasons.length;
        expect(reasons.at(-1)).toContain("m2's host admits no jobs: overheated");
        yield* Fiber.interrupt(m2.fiber);
        yield* connect(agents, { name: "other", platform: "x86_64-linux" });
        yield* later("1 minute");
        expect(reasons).toHaveLength(told);
      }),
  );

  it.effect("says that its host's stalls keep jobs from starting, however much is free", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const dev = yield* connect(agents, {
        name: "dev",
        platform: "x86_64-linux",
        slots: 4,
        memory: 32 * GiB,
        headroom: 8 * GiB,
        room: { free: 23 * GiB, pressure: 34 },
      });

      for (const id of ["a", "b"])
        yield* Effect.forkChild(
          agents.run({ id, token: id }, "x86_64-linux", { memory: 2 * GiB }),
        ).pipe(Effect.andThen(ticks));
      expect(dev.orders).toHaveLength(1);
      expect(yield* agents.reservations).toMatchObject([
        { slots: { taken: 1, of: 4 }, evaluations: null, stalls: true },
      ]);
    }),
  );

  it.effect("a task of several systems says whose agents it waits for, and the room it needs", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, {
        name: "dev-hauke-tasks",
        platform: "x86_64-linux",
        portableOnly: true,
        slots: 4,
        memory: 32 * GiB,
        headroom: 8 * GiB,
        room: { free: 1 * GiB, pressure: 0 },
      });
      yield* Effect.forkChild(
        agents.run({ id: "busy", token: "busy" }, "aarch64-linux", {
          also: ["x86_64-linux"],
          memory: 1 * GiB,
        }),
      );
      yield* ticks;
      const reasons: Array<string> = [];

      yield* Effect.forkChild(
        agents.run({ id: "test", token: "test" }, "aarch64-linux", {
          also: ["x86_64-linux"],
          memory: 4 * GiB,
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        }),
      );

      yield* ticks;
      expect(reasons).toEqual(["a slot of dev-hauke-tasks with room for its 4.0 GiB"]);
    }),
  );

  it.effect(
    "a job waits for a busy agent that holds it whole instead of running alone on a free smaller one",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const large = yield* connect(agents, { name: "large", slots: 3, memory: 7.5 * GiB });
        yield* Effect.forkChild(
          agents.run({ id: "busy", token: "busy" }, "aarch64-darwin", { memory: 2 * GiB }),
        );
        yield* ticks;
        const small = yield* connect(agents, { name: "small", slots: 2, memory: 4.5 * GiB });
        const reasons: Array<string> = [];

        const big = yield* Effect.forkChild(
          agents.run({ id: "big", token: "big" }, "aarch64-darwin", {
            memory: 6 * GiB,
            onWaiting: (reason) => Effect.sync(() => reasons.push(reason)),
          }),
        );

        yield* ticks;
        expect(small.orders).toEqual([]);
        expect(reasons).toEqual(["a slot of large with room for its 6.0 GiB"]);

        // A job that queued after it would fit beside `busy`, but the large agent keeps its room for `big`.
        yield* Effect.forkChild(
          agents.run({ id: "later", token: "later" }, "aarch64-darwin", { memory: 1 * GiB }),
        );
        yield* ticks;
        expect(small.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["later"]);
        expect(agents.usage().find((a) => a.name === "large")).toMatchObject({ room: 0 });

        yield* agents.exited(auth("large"), "busy", 0);
        yield* ticks;
        expect(large.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
          "busy",
          "big",
        ]);
        yield* Fiber.interrupt(big);
      }),
  );

  it.effect(
    "a job of its own platform larger than every other agent of it goes to one that takes only other systems' tasks",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const started = (agent: { readonly orders: ReadonlyArray<AgentOrder> }) =>
          agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 4,
          memory: 31.5 * GiB,
          portableOnly: true,
        });

        // While no plain agent of x86_64-linux was seen, it waits for one, however large.
        expect(
          yield* agents.run({ id: "early", token: "early" }, "x86_64-linux", {
            wait: false,
            memory: 9.7 * GiB,
          }),
        ).toBe(-2);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 3,
          memory: 5.5 * GiB,
        });

        const run = (id: string, memory: number | null) =>
          Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", { memory }));

        yield* run("play", 9.7 * GiB);
        yield* run("small", 2 * GiB);
        yield* run("unmeasured", null);
        yield* ticks;
        expect(started(dev)).toEqual(["play"]);
        expect(started(tower)).toEqual(["small", "unmeasured"]);

        // The tower sleeps: a large job still goes to dev-hauke-tasks, and a small one waits for the tower.
        yield* Fiber.interrupt(tower.fiber);
        yield* later("10 minutes");
        yield* run("play-2", 9.7 * GiB);
        yield* run("small-2", 2 * GiB);
        yield* ticks;
        expect(started(dev)).toEqual(["play", "play-2"]);

        // An agent that offers no slots, such as one that only deploys, runs no job, so it doesn't count.
        yield* connect(agents, { name: "deploys", platform: "x86_64-linux", slots: 0 });
        yield* run("play-3", 9.7 * GiB);
        yield* ticks;
        expect(started(dev)).toEqual(["play", "play-2", "play-3"]);

        // A plain agent that says nothing of its memory may hold any job, so none goes past it.
        const unsized = yield* connect(agents, { name: "unsized", platform: "x86_64-linux" });
        yield* run("play-4", 9.7 * GiB);
        yield* ticks;
        expect(started(unsized)).toEqual(["small-2"]);
        expect(started(dev)).toEqual(["play", "play-2", "play-3"]);
      }),
  );

  it.effect(
    "a job that waits for the agent that holds it whole wakes no sleeper too small for it",
    () =>
      Effect.gen(function* () {
        const { agents, woken } = sleeping(Effect.void);

        const dev = yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 1,
          memory: 31.5 * GiB,
          portableOnly: true,
        });

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 3,
          memory: 5.5 * GiB,
        });

        yield* Fiber.interrupt(tower.fiber);
        yield* later("10 minutes");

        const run = (id: string, memory: number) =>
          Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", { memory }));

        yield* run("play", 9.7 * GiB);
        yield* ticks;
        expect(dev.orders.map((o) => o._tag === "Start" && o.job)).toEqual(["play"]);

        // The next Play build waits for dev-hauke-tasks, which holds it whole: the tower couldn't take it.
        yield* run("play-2", 9.7 * GiB);
        yield* later("5 minutes");
        expect(woken.count).toBe(0);

        // A job the tower takes still wakes it.
        yield* run("small", 2 * GiB);
        yield* ticks;
        expect(woken.count).toBe(1);
      }),
  );

  it.effect(
    "a job keeps waiting for an agent that holds it whole while that one is away briefly, and then runs alone on a smaller one",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const large = yield* connect(agents, { name: "large", slots: 1, memory: 7.5 * GiB });
        yield* Effect.forkChild(
          agents.run({ id: "busy", token: "busy" }, "aarch64-darwin", { memory: 2 * GiB }),
        );
        yield* ticks;
        const small = yield* connect(agents, { name: "small", slots: 1, memory: 4.5 * GiB });

        const big = yield* Effect.forkChild(
          agents.run({ id: "big", token: "big" }, "aarch64-darwin", { memory: 6 * GiB }),
        );

        yield* ticks;
        // Agents lose the controller for a few seconds many times an hour.
        yield* Fiber.interrupt(large.fiber);
        yield* later("1 minute");
        expect(small.orders).toEqual([]);

        yield* later("5 minutes");
        expect(small.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["big"]);
        yield* Fiber.interrupt(big);
      }),
  );

  it.effect("an agent that offers no slots holds no job back from a smaller one", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "large", slots: 0, memory: 7.5 * GiB });
      const small = yield* connect(agents, { name: "small", slots: 1, memory: 4.5 * GiB });

      const big = yield* Effect.forkChild(
        agents.run({ id: "big", token: "big" }, "aarch64-darwin", { memory: 6 * GiB }),
      );

      yield* ticks;
      expect(small.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["big"]);
      yield* Fiber.interrupt(big);
    }),
  );

  it.effect("a job larger than every agent keeps room on one, and runs there alone", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const only = yield* connect(agents, { name: "only", slots: 3, memory: 5.5 * GiB });
      yield* Effect.forkChild(
        agents.run({ id: "busy", token: "busy" }, "aarch64-darwin", { memory: 2 * GiB }),
      );
      yield* ticks;

      const big = yield* Effect.forkChild(
        agents.run({ id: "big", token: "big" }, "aarch64-darwin", { memory: 8 * GiB }),
      );

      // It would fit beside `busy`, but the agent keeps its room for `big`.
      yield* Effect.forkChild(
        agents.run({ id: "later", token: "later" }, "aarch64-darwin", { memory: 1 * GiB }),
      );
      yield* ticks;
      const started = () => only.orders.map((o) => (o._tag === "Start" ? o.job : o._tag));
      expect(started()).toEqual(["busy"]);

      yield* agents.exited(auth("only"), "busy", 0);
      yield* ticks;
      expect(started()).toEqual(["busy", "big"]);
      yield* Fiber.interrupt(big);
    }),
  );

  it.effect.each([
    { live: false, main: false },
    { live: true, main: false },
    { live: false, main: true },
    { live: true, main: true },
  ])(
    "a job that goes before an evaluation, or is larger than every agent, keeps no room where a hold waits for that evaluation (%o)",
    ({ live, main }) =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 3,
          memory: 5.5 * GiB,
          evaluates: true,
          host: "tower",
          ...(live
            ? { headroom: 4 * GiB, reach: 5.5 * GiB, room: { free: 5.5 * GiB, pressure: 0 } }
            : {}),
        });

        const begin = (id: string, options: Parameters<typeof agents.run>[2]) =>
          Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", options));

        yield* begin("busy", { memory: 2 * GiB });
        yield* ticks;

        const big = yield* begin("big", {
          memory: (main ? 5 : 6) * GiB,
          rank: { project: "app", expected: 0, run: 0, main },
        });

        yield* ticks;
        yield* begin("eval", { memory: 4 * GiB, evaluation: true });
        yield* ticks;
        const release = yield* Deferred.make<void>();
        const granted: Array<string> = [];

        yield* Effect.forkChild(
          Effect.scoped(
            agents
              .hold("tower", GiB)
              .pipe(
                Effect.andThen(Effect.sync(() => granted.push("hold"))),
                Effect.andThen(Deferred.await(release)),
              ),
          ),
        );
        yield* ticks;
        const started = () => tower.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

        // The hold waits for the evaluation, which the drain for `big` would keep off the agent for good.
        yield* agents.exited(auth("tower"), "busy", 0);
        yield* ticks;
        expect(started()).toEqual(["busy", "eval"]);
        yield* agents.exited(auth("tower"), "eval", 0);
        yield* ticks;
        expect(granted).toEqual(["hold"]);
        yield* Deferred.succeed(release, undefined);
        yield* ticks;
        expect(started()).toEqual(["busy", "eval", "big"]);
        yield* Fiber.interrupt(big);
      }),
  );

  it.effect(
    "a job that waits for an agent without a known memory leaves the room to keep to others",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* connect(agents, { name: "mac", slots: 1 });
        yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 3,
          memory: 5 * GiB,
        });

        const job = (id: string, platform: string, memory: number) =>
          Effect.forkChild(agents.run({ id, token: id }, platform, { memory })).pipe(
            Effect.andThen(ticks),
          );

        yield* job("busy-mac", "aarch64-darwin", GiB);
        yield* job("busy-tower", "x86_64-linux", 2 * GiB);
        yield* job("next-mac", "aarch64-darwin", GiB);
        yield* job("big", "x86_64-linux", 4 * GiB);
        expect((yield* agents.reservations).map((r) => r.drain?.job)).toEqual(["big"]);
      }),
  );

  it.effect("a push's evaluation keeps no room from an older one that a hold waits for", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 3,
        evaluates: true,
        evaluations: 2,
        memory: 6 * GiB,
        host: "tower",
      });

      const job = (id: string, memory: number, evaluation = false, main = false) =>
        Effect.forkChild(
          agents.run({ id, token: id }, "x86_64-linux", {
            memory,
            evaluation,
            rank: { project: "app", expected: 0, run: 0, main },
          }),
        ).pipe(Effect.andThen(ticks));

      yield* job("busy-1", 2 * GiB);
      yield* job("busy-2", 2 * GiB);
      yield* job("older", 4 * GiB, true);
      yield* Effect.forkChild(Effect.scoped(agents.hold("tower", 5 * GiB)));
      yield* ticks;
      yield* job("push", 4 * GiB, true, true);
      yield* agents.exited(auth("tower"), "busy-2", 0);
      yield* ticks;
      expect(tower.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []))).toEqual([
        "busy-1",
        "busy-2",
        "older",
      ]);
    }),
  );

  it.effect("a waiting job no longer names an agent that offers no slots now", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      for (const name of ["one", "two"]) {
        yield* connect(agents, { name, slots: 1 });
        yield* Effect.forkChild(agents.run({ id: name, token: name }, "aarch64-darwin"));
        yield* ticks;
      }

      const { reasons } = yield* waitFor(agents, "waits", "aarch64-darwin");
      yield* agents.offer(auth("two"), 0, null);
      yield* ticks;
      expect(reasons).toEqual(["a slot of one or two", "a slot of one"]);
    }),
  );

  it.effect(
    "a large job keeps room, not the evaluation before it that waits for an evaluation slot",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const agent = yield* connect(agents, {
          name: "tasks",
          platform: "x86_64-linux",
          slots: 6,
          evaluates: true,
          evaluations: 2,
          memory: 24 * GiB,
        });

        const job = (id: string, memory: number, evaluation = false) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "x86_64-linux", { evaluation, memory: memory * GiB }),
          ).pipe(Effect.andThen(ticks));

        const ends = (id: string) =>
          agents.exited(auth("tasks"), id, 0).pipe(Effect.andThen(ticks));

        const started = () => agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));
        const kept = Effect.map(agents.reservations, (all) => all.map((r) => r.drain?.job));

        yield* job("evaluation-1", 5, true);
        yield* job("evaluation-2", 5, true);
        yield* job("busy-1", 4);
        yield* job("busy-2", 4);
        yield* job("evaluation-3", 0.6, true);
        yield* job("static", 11);
        yield* job("knip", 2);
        expect(started()).toEqual(["evaluation-1", "evaluation-2", "busy-1", "busy-2"]);
        expect(yield* kept).toEqual(["static"]);

        // It goes first all the same once a slot is free, and the large job keeps what is left.
        yield* ends("evaluation-1");
        expect(started().slice(4)).toEqual(["evaluation-3"]);
        expect(yield* kept).toEqual(["static"]);
        yield* ends("busy-1");
        expect(started().slice(5)).toEqual(["static", "knip"]);
      }),
  );

  it.effect(
    "an evaluation keeps room while an audit has the only evaluation slot, and stops it",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        const room = (free: number, held: Record<string, number>) => ({
          free: free * GiB,
          pressure: 0,
          held: Object.fromEntries(Object.entries(held).map(([id, n]) => [id, n * GiB])),
        });

        const agent = yield* connect(agents, {
          name: "tasks",
          platform: "x86_64-linux",
          slots: 3,
          evaluates: true,
          evaluations: 1,
          headroom: GiB,
          reach: 14 * GiB,
          room: room(14, {}),
        });

        const job = (id: string, memory: number, evaluation = false, background = false) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "x86_64-linux", {
              evaluation,
              background,
              memory: memory * GiB,
            }),
          ).pipe(Effect.andThen(ticks));

        const says = (free: number, held: Record<string, number>) =>
          agents.offer(auth("tasks"), 3, room(free, held)).pipe(Effect.andThen(ticks));

        const orders = () => agent.orders.map((o) => `${o._tag} ${"job" in o ? o.job : ""}`);

        yield* job("audit", 5, true, true);
        yield* says(9, { audit: 5 });
        yield* job("busy", 5);
        yield* says(4, { audit: 5, busy: 5 });
        yield* job("evaluation", 5, true);
        yield* job("small", 2);
        expect(orders()).toEqual(["Start audit", "Start busy", "Stop audit"]);
        yield* agents.exited(auth("tasks"), "audit", 143);
        yield* says(9, { busy: 5 });
        expect(orders().slice(3)).toEqual(["Start evaluation", "Start small"]);
      }),
  );

  describe("whose run is cancelled or replaced", () => {
    /** An agent of 16 GiB with a job of 8 GiB, whose worker stops when told to. */
    const setup = Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { name: "tasks", slots: 6, memory: 16 * GiB });

      const job = (id: string, memory: number, options: Parameters<typeof agents.run>[2] = {}) =>
        Effect.forkChild(
          agents.run({ id, token: id }, "aarch64-darwin", { memory: memory * GiB, ...options }),
        ).pipe(Effect.tap(() => ticks));

      /** The agent answers each stop order, also for a job it never heard of. */
      const answers = Effect.suspend(() =>
        Effect.forEach(
          agent.orders.splice(0).flatMap((o) => (o._tag === "Stop" ? [o.job] : [])),
          (id) => agents.exited(auth("tasks"), id, 143),
        ),
      ).pipe(Effect.andThen(ticks));

      const jobs = Effect.map(agents.reservations, (all) =>
        all.flatMap((r) => [`${r.slots.taken} slots`, ...r.jobs.map((j) => j.job)]),
      );

      const started = () => agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

      yield* job("busy", 8);
      expect(started()).toEqual(["busy"]);
      agent.orders.length = 0;

      return { agents, agent, job, jobs, started, answers };
    });

    // On 25 Dec each cancelled run left two jobs that held 16 GiB of dev-hauke until its agent connected again.
    it.effect("leaves nothing of its waiting jobs, and the next run's gets the room", () =>
      Effect.gen(function* () {
        const { agents, job, jobs, started } = yield* setup;

        // The first keeps the room the others would fit into.
        const waiting = [
          ["static", yield* job("static", 12)],
          ["browser", yield* job("browser", 7)],
          ["lint", yield* job("lint", 1)],
        ] as const;

        const next = yield* job("next", 8);

        // As Jobs ends each: first its stop, and then nothing waits for it any more.
        for (const [id] of waiting) yield* agents.stop(id);

        for (const [, fiber] of waiting) yield* Fiber.interrupt(fiber);
        yield* ticks;
        expect(yield* jobs).toEqual(["2 slots", "busy", "next"]);
        expect(started()).toEqual(["next"]);
        yield* Fiber.interrupt(next);
      }),
    );

    it.effect("stops one that got its place from another that left before it", () =>
      Effect.gen(function* () {
        const { agents, job, jobs, answers } = yield* setup;
        const first = yield* job("static", 12);
        const second = yield* job("browser", 7);

        for (const [id, fiber] of [
          ["static", first],
          ["browser", second],
        ] as const) {
          yield* agents.stop(id);
          yield* Fiber.interrupt(fiber);
          yield* ticks;
        }

        yield* answers;
        expect(yield* jobs).toEqual(["1 slots", "busy"]);
      }),
    );

    it.effect("takes back the place of one that hadn't heard of it yet", () =>
      Effect.gen(function* () {
        const { agents, job, jobs, started } = yield* setup;
        // Its wait is still being written down as it gets the place, as on a busy disk.
        const slow = yield* job("slow", 12, { onWaiting: () => Effect.never });
        yield* agents.exited(auth("tasks"), "busy", 0);
        yield* ticks;
        expect(yield* jobs).toEqual(["1 slots", "slow"]);
        const next = yield* job("next", 8);
        yield* Fiber.interrupt(slow);
        yield* ticks;
        expect(yield* jobs).toEqual(["1 slots", "next"]);
        expect(started()).toEqual(["next"]);
        yield* Fiber.interrupt(next);
      }),
    );

    it.effect("starts none whose place was still being journaled", () =>
      Effect.gen(function* () {
        const { agents, job, jobs, started, answers } = yield* setup;
        const journal = yield* Deferred.make<void>();
        const placing = yield* job("placing", 4, { placing: () => Deferred.await(journal) });
        yield* agents.stop("placing");
        const ends = yield* Effect.forkChild(Fiber.interrupt(placing));
        yield* ticks;
        yield* Deferred.succeed(journal, undefined);
        yield* Fiber.join(ends);
        yield* ticks;
        expect(started()).toEqual([]);
        yield* answers;
        expect(yield* jobs).toEqual(["1 slots", "busy"]);
      }),
    );

    it.effect("loses one whose agent left while its place was being journaled", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { name: "tasks", slots: 1, memory: 16 * GiB });
        const journal = yield* Deferred.make<void>();

        const placing = yield* Effect.forkChild(
          agents.run({ id: "placing", token: "t" }, "aarch64-darwin", {
            memory: 4 * GiB,
            placing: () => Deferred.await(journal),
          }),
        );

        yield* ticks;
        yield* Fiber.interrupt(agent.fiber);
        yield* Deferred.succeed(journal, undefined);
        yield* later("10 seconds");
        const back = yield* connect(agents, { name: "tasks", slots: 1, memory: 16 * GiB });
        expect(yield* Fiber.join(placing)).toBe(-1);
        expect((yield* agents.reservations).map((r) => r.slots.taken)).toEqual([0]);

        const next = yield* Effect.forkChild(
          agents.run({ id: "next", token: "t" }, "aarch64-darwin", { memory: 16 * GiB }),
        );

        yield* ticks;
        expect(back.orders.map((o) => o._tag)).toEqual(["Start"]);
        yield* Fiber.interrupt(next);
      }),
    );

    // Giving a place back hands places out again, here in the middle of handing them out.
    it.effect("keeps every other job in the queue when one's place can't be journaled", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const codes: Array<string> = [];

        const job = (
          id: string,
          platform: string,
          options: Parameters<typeof agents.run>[2] = {},
        ) =>
          Effect.forkChild(
            agents
              .run({ id, token: id }, platform, options)
              .pipe(Effect.tap((code) => Effect.sync(() => codes.push(`${id} ${code}`)))),
          ).pipe(Effect.tap(() => ticks));

        yield* job("unwritten", "aarch64-darwin", {
          placing: () => Effect.die(new Error("the disk is full")),
        });
        yield* job("second", "aarch64-darwin");
        yield* job("for another agent", "x86_64-linux");
        const mac = yield* connect(agents, { slots: 2 });
        expect(codes).toEqual(["unwritten -1"]);
        expect(mac.orders.map((o) => (o._tag === "Start" ? o.job : ""))).toEqual(["second"]);
        const linux = yield* connect(agents, { name: "linux", platform: "x86_64-linux" });
        expect(linux.orders.map((o) => (o._tag === "Start" ? o.job : ""))).toEqual([
          "for another agent",
        ]);
      }),
    );

    it.effect("ends when stopped while its own first look at the queue waits for a write", () =>
      Effect.gen(function* () {
        const { agents, job } = yield* setup;
        let writes = 0;

        // It says that it waits for a job to stop, once that was told to, and the next look at the queue writes so.
        yield* Effect.forkChild(
          Effect.scoped(
            agents.hold("tasks", 12 * GiB, {
              label: "hold",
              onWaiting: () => (writes++ === 0 ? Effect.void : Effect.sleep("1 minute")),
            }),
          ),
        );

        yield* ticks;
        yield* agents.stop("busy");
        const last = yield* job("last", 1);
        yield* agents.stop("last");
        yield* later("5 minutes");
        expect(last.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(last)).toBe(-2);
      }),
    );

    it.effect("starts when it gets its place during its own first look at the queue", () =>
      Effect.gen(function* () {
        const lost: Array<number> = [];

        // Effect lets other fibers run once one did so many operations. One of these budgets ends just as the place is given.
        for (let budget = 12; budget <= 60; budget++) {
          const { agents, job, started } = yield* setup;
          let writes = 0;
          let written = false;

          // As above, but the write asks each turn whether it is done: a Deferred would resume the job's look at once,
          // before its place is given. The hold stays, or its end would give the job its place.
          yield* Effect.forkChild(
            Effect.scoped(
              agents
                .hold("tasks", 12 * GiB, {
                  label: "hold",
                  onWaiting: () =>
                    writes++ === 0
                      ? Effect.void
                      : Effect.yieldNow.pipe(
                          Effect.repeat({ until: () => written }),
                          Effect.asVoid,
                        ),
                })
                .pipe(Effect.andThen(Effect.never)),
            ),
          );

          yield* ticks;
          yield* agents.stop("busy");
          yield* job("last", 1);
          expect(writes).toBe(2);

          const freed = yield* Effect.forkChild(
            Effect.suspend(() => {
              written = true;

              return agents.exited(auth("tasks"), "busy", 0);
            }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)),
          );

          yield* Fiber.join(freed);
          yield* ticks;

          if (!started().includes("last")) lost.push(budget);
        }

        expect(lost).toEqual([]);
      }),
    );

    it.effect("keeps its turn when what it waits for can't be written", () =>
      Effect.gen(function* () {
        const { agents, job, started } = yield* setup;
        const full = () => Effect.die(new Error("the disk is full"));
        yield* job("unwritten", 12, { onWaiting: full });
        yield* job("next", 6);
        expect(started()).toEqual([]);
        yield* agents.exited(auth("tasks"), "busy", 0);
        yield* ticks;
        expect(started()).toEqual(["unwritten"]);
        yield* agents.exited(auth("tasks"), "unwritten", 0);
        yield* ticks;
        expect(started()).toEqual(["unwritten", "next"]);
      }),
    );

    it.effect("ends the wait of a job stopped by itself", () =>
      Effect.gen(function* () {
        const { agents, job, jobs } = yield* setup;
        const waiting = yield* job("static", 12);
        yield* agents.stop("static");
        expect(yield* Fiber.join(waiting)).toBe(-2);
        expect(yield* jobs).toEqual(["1 slots", "busy"]);
      }),
    );
  });

  it.effect("one that drops while it still registers is gone", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // The second waits for the agent, and once that is there for the first, which takes a slow write to say.
      for (const label of ["first", "second"]) {
        let writes = 0;

        yield* Effect.forkChild(
          Effect.scoped(
            agents
              .hold("tower", 4 * GiB, {
                label,
                onWaiting: () => (writes++ === 0 ? Effect.void : Effect.sleep("1 minute")),
              })
              .pipe(Effect.andThen(Effect.never)),
          ),
        );

        yield* ticks;
      }

      const tower = yield* connect(agents, { name: "tower", slots: 2, memory: 6 * GiB });
      yield* Fiber.interrupt(tower.fiber);
      yield* later("10 minutes");
      expect(agents.usage().map((a) => [a.name, a.connected])).toEqual([["tower", false]]);
    }),
  );

  it.effect("a waiting job keeps room on one agent that holds it, not on every one", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const one = yield* connect(agents, { name: "one", slots: 3, memory: 7.5 * GiB });
      const two = yield* connect(agents, { name: "two", slots: 3, memory: 7.5 * GiB });

      for (const id of ["busy-1", "busy-2"])
        yield* Effect.forkChild(
          agents.run({ id, token: id }, "aarch64-darwin", {
            memory: 2 * GiB,
            prefer: [id === "busy-1" ? "one" : "two"],
          }),
        );
      yield* ticks;

      const big = yield* Effect.forkChild(
        agents.run({ id: "big", token: "big" }, "aarch64-darwin", { memory: 6 * GiB }),
      );

      yield* Effect.forkChild(
        agents.run({ id: "later", token: "later" }, "aarch64-darwin", { memory: 1 * GiB }),
      );
      yield* ticks;
      const started = (a: typeof one) => a.orders.map((o) => (o._tag === "Start" ? o.job : o._tag));
      expect(started(one)).toEqual(["busy-1"]);
      expect(started(two)).toEqual(["busy-2", "later"]);
      yield* Fiber.interrupt(big);
    }),
  );

  it.effect("a waiting job without a recorded peak keeps the room `each` gives it", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { slots: 3, memory: 8 * GiB, each: 4 * GiB });

      for (const id of ["a", "b"])
        yield* Effect.forkChild(
          agents.run({ id, token: id }, "aarch64-darwin", { memory: 3 * GiB }),
        );
      yield* ticks;

      const unknown = yield* Effect.forkChild(
        agents.run({ id: "unknown", token: "unknown" }, "aarch64-darwin"),
      );

      // Small enough for the 2 GiB left, but it queued after the one that waits for 4 GiB.
      yield* Effect.forkChild(
        agents.run({ id: "later", token: "later" }, "aarch64-darwin", { memory: 2 * GiB }),
      );
      yield* ticks;
      expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual(["a", "b"]);

      yield* agents.exited(auth(), "a", 0);
      yield* ticks;
      expect(agent.orders.map((o) => (o._tag === "Start" ? o.job : o._tag))).toEqual([
        "a",
        "b",
        "unknown",
      ]);
      yield* Fiber.interrupt(unknown);
    }),
  );

  it.effect("shares its memory between the slots it offers when it has no `each`", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { slots: 9, memory: 4 * GiB });

      for (const id of Array.from({ length: 9 }, (_, i) => `j${i}`))
        yield* Effect.forkChild(agents.run({ id, token: id }, "aarch64-darwin"));
      yield* ticks;
      expect(agent.orders).toHaveLength(9);
    }),
  );
});

describe("an agent that admits by its host's memory", () => {
  const GiB = 1024 ** 3;

  const started = (agent: { readonly orders: ReadonlyArray<AgentOrder> }) =>
    agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

  const job = (agents: Agents.Agents["Service"], id: string, memory?: number) =>
    Effect.forkChild(
      agents.run({ id, token: id }, "x86_64-linux", memory === undefined ? {} : { memory }),
    );

  /** dev-hauke's task agent: 4 slots, its floor as `memory` for older controllers, its reach. */
  const devHauke = (room: HostMemory.Live | null) => ({
    name: "dev-hauke-tasks",
    platform: "x86_64-linux",
    slots: 4,
    memory: 5 * GiB,
    each: 2.5 * GiB,
    headroom: 8 * GiB,
    reach: 30 * GiB,
    room,
  });

  const offer = (agents: Agents.Agents["Service"], room: HostMemory.Live | null) =>
    agents.offer(auth("dev-hauke-tasks"), 4, room);

  it.effect("always runs one job when nothing runs, however full the host", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      // Interactive agents hold everything and the host stalls: CI still moves.
      const agent = yield* connect(agents, devHauke({ free: -2 * GiB, pressure: 80 }));
      yield* job(agents, "a", 4 * GiB);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      expect(agents.usage()[0]).toMatchObject({ free: 3, room: 0 });
    }),
  );

  describe("builds beyond its places", () => {
    /** Runs up to two builds as ever, and two more as jobs of 6 GiB. */
    const extra = (free: number) => ({
      ...devHauke({ free: free * GiB, pressure: 0 }),
      name: "builder",
      builds: 2,
      extraBuildMemory: 6 * GiB,
    });

    const build = (
      agents: Agents.Agents["Service"],
      id: string,
      options: Parameters<Agents.Agents["Service"]["run"]>[2] = {},
    ) =>
      Effect.forkChild(
        agents.run({ id, token: id }, "x86_64-linux", {
          build: `/nix/store/${id.repeat(16)}-check.drv`,
          ...options,
        }),
      );

    const builds = (agents: Agents.Agents["Service"], ...ids: ReadonlyArray<string>) =>
      Effect.andThen(
        Effect.forEach(ids, (id) => build(agents, id), { discard: true }),
        ticks,
      );

    /** Its host says its memory again, as every 5 seconds. */
    const say = (agents: Agents.Agents["Service"], free: number, pressure = 0) =>
      Effect.andThen(agents.offer(auth("builder"), 4, { free: free * GiB, pressure }), ticks);

    it.effect("are off by default, as for an agent from before the setting", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { extraBuildMemory: _, ...before } = extra(40);
        const agent = yield* connect(agents, before);
        yield* builds(agents, "b1", "b2", "b3");
        yield* say(agents, 40);
        expect(started(agent)).toEqual(["b1", "b2"]);
        expect((yield* agents.reservations)[0]).toMatchObject({ jobs: [], slots: { taken: 0 } });
      }),
    );

    it.effect("start with room for them, and wait without, while the first ones need none", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const reasons: Array<string> = [];
        const agent = yield* connect(agents, extra(1));
        yield* builds(agents, "b1", "b2");
        yield* build(agents, "b3", {
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        });
        yield* say(agents, 5.9);
        expect(started(agent)).toEqual(["b1", "b2"]);
        expect(reasons).toEqual([
          "an agent of x86_64-linux that builds to take it; beyond 2 builds, builder needs a slot and 6.0 GiB for one more",
        ]);
        expect((yield* agents.reservations)[0]).toMatchObject({ free: 5.9 * GiB, jobs: [] });
        yield* say(agents, 6);
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);
      }),
    );

    it.effect("hold a slot and their memory until they end, and are at most as many again", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, extra(11));
        yield* builds(agents, "b1", "b2", "b3", "b4", "b5");
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);
        yield* TestClock.adjust("20 minutes");
        yield* say(agents, 11);
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);

        expect((yield* agents.reservations)[0]).toMatchObject({
          room: 5 * GiB,
          jobs: [{ job: "b3", bytes: 6 * GiB }],
          slots: { taken: 1, of: 4 },
        });
        yield* say(agents, 40);
        expect(started(agent)).toEqual(["b1", "b2", "b3", "b4"]);
        // The place of the first two is free again, whatever the host holds.
        yield* say(agents, 0);
        yield* agents.exited(auth("builder"), "b1", 0);
        yield* ticks;
        expect(started(agent)).toEqual(["b1", "b2", "b3", "b4", "b5"]);
      }),
    );

    it.effect("don't start without a free slot, nor while the host takes no builds", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { ...extra(40), slots: 1 });
        const room = { free: 40 * GiB, pressure: 0 };
        yield* job(agents, "a", 1 * GiB);
        yield* builds(agents, "b1", "b2", "b3");
        expect(started(agent)).toEqual(["a", "b1", "b2"]);
        yield* agents.offer(auth("builder"), 2, room, null, "disk");
        yield* ticks;
        expect(started(agent)).toEqual(["a", "b1", "b2"]);
        yield* agents.offer(auth("builder"), 2, room, null, null);
        yield* ticks;
        expect(started(agent)).toEqual(["a", "b1", "b2", "b3"]);
      }),
    );

    it.effect("don't start on an old sample, nor while the host stalls on memory", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, extra(40));
        yield* builds(agents, "b1", "b2");
        yield* TestClock.adjust("31 seconds");
        yield* builds(agents, "b3");
        expect(started(agent)).toEqual(["b1", "b2"]);
        yield* say(agents, 40, 50);
        expect(started(agent)).toEqual(["b1", "b2"]);
        yield* say(agents, 40);
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);
      }),
    );

    it.effect("nor on a sample that grew old while a hold heard what it waits for", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const room = { free: GiB, pressure: 0 };
        yield* connect(agents, { name: "other", memory: GiB, headroom: GiB, room });
        yield* Effect.forkChild(agents.run({ id: "x", token: "x" }, "aarch64-darwin"));
        yield* TestClock.adjust("10 seconds");
        const agent = yield* connect(agents, { ...extra(40), slots: 1 });
        yield* job(agents, "a", 1 * GiB);
        yield* builds(agents, "b1", "b2", "b3");
        yield* TestClock.adjust("5 seconds");
        const told: Array<string> = [];
        yield* Effect.forkChild(
          Effect.scoped(
            agents.hold("other", 9 * GiB, {
              onWaiting: (reason) =>
                told.push(reason) === 1 ? Effect.void : Effect.sleep("13 seconds"),
            }),
          ),
        );
        yield* ticks;
        yield* TestClock.adjust("16 seconds");
        // Frees b3's slot, 21 seconds after its agent said its memory, and `other` said nothing for 31.
        yield* Effect.forkChild(agents.exited(auth("builder"), "a", 0));
        yield* ticks;
        expect(told[1]).toBe("9.0 GiB of other's host, which hasn't said its memory lately");
        yield* TestClock.adjust("13 seconds");
        yield* ticks;
        expect(started(agent)).toEqual(["a", "b1", "b2"]);
        yield* agents.offer(auth("builder"), 1, { free: 40 * GiB, pressure: 0 });
        yield* ticks;
        expect(started(agent)).toEqual(["a", "b1", "b2", "b3"]);
      }),
    );

    it.effect("leave no hold and no evaluation the room they took", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { ...extra(6), evaluates: true, evaluations: 2 });
        yield* builds(agents, "b1", "b2", "b3");
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);
        yield* Effect.forkChild(
          agents.run({ id: "eval", token: "e" }, "x86_64-linux", {
            evaluation: true,
            memory: 6 * GiB,
          }),
        );
        yield* ticks;
        expect(started(agent)).toEqual(["b1", "b2", "b3"]);
        let granted = false;
        yield* Effect.forkChild(
          Effect.scoped(
            agents
              .hold("builder", 5.5 * GiB, { label: "drill" })
              .pipe(
                Effect.andThen(Effect.sync(() => (granted = true))),
                Effect.andThen(Effect.never),
              ),
          ),
        );
        yield* ticks;
        expect(granted).toBe(false);
      }),
    );

    it.effect("leave the room kept for a waiting job, and take none a job could use now", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, extra(10));
        yield* builds(agents, "b1", "b2");
        yield* job(agents, "small", 1 * GiB);
        yield* ticks;
        yield* job(agents, "big", 12 * GiB);
        yield* builds(agents, "b3");
        // 11 GiB beside `small` would hold b3, but the agent keeps them for `big`.
        yield* say(agents, 12);
        expect(started(agent)).toEqual(["b1", "b2", "small"]);
        // Room for one of the two: the job goes first.
        yield* say(agents, 14);
        expect(started(agent)).toEqual(["b1", "b2", "small", "big"]);
        yield* say(agents, 19);
        expect(started(agent)).toEqual(["b1", "b2", "small", "big", "b3"]);
      }),
    );

    it.effect("don't take the room a hold waits for", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, extra(8));
        yield* builds(agents, "b1", "b2");
        yield* job(agents, "a", 1 * GiB);
        yield* ticks;
        yield* Effect.forkChild(
          Effect.scoped(
            Effect.andThen(agents.hold("builder", 9 * GiB, { label: "drill" }), Effect.never),
          ),
        );
        yield* builds(agents, "b3");
        yield* say(agents, 9);
        expect(started(agent)).toEqual(["b1", "b2", "a"]);
      }),
    );

    it.effect(
      "don't pass a job that waits for memory there while another agent keeps the room",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const agent = yield* connect(agents, extra(12));
          yield* connect(agents, { memory: 1 * GiB });
          yield* builds(agents, "b1", "b2", "b3", "b4");
          const push = { memory: 1 * GiB, rank: { project: "a", expected: 1, main: true, run: 1 } };

          for (const id of ["push", "waits"])
            yield* Effect.forkChild(agents.run({ id, token: id }, "aarch64-darwin", push));
          yield* ticks;
          yield* job(agents, "large", 9 * GiB);
          yield* builds(agents, "b5", "b6");
          yield* say(agents, 12);
          yield* agents.exited(auth("builder"), "b3", 0);
          yield* ticks;
          expect(started(agent)).toEqual(["b1", "b2", "b3", "b4"]);
          yield* say(agents, 12);
          yield* agents.exited(auth("builder"), "b4", 0);
          yield* ticks;
          expect(started(agent)).toEqual(["b1", "b2", "b3", "b4", "large"]);
        }),
    );

    it.effect(
      "don't start while the host hasn't said its memory, though the agent has some of its own",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const { headroom: _, room: __, ...own } = extra(40);
          const agent = yield* connect(agents, { ...own, memory: 40 * GiB });
          yield* builds(agents, "b1", "b2", "b3");
          expect(started(agent)).toEqual(["b1", "b2"]);
        }),
    );

    it.effect("keep their slot and memory through a restart and a reconnect", () =>
      Effect.gen(function* () {
        const before = Agents.make("key", 1);
        const journal = new Map<string, Agents.Placement>();
        yield* connect(before, extra(24));

        for (const id of ["b1", "b2", "b3", "b4"])
          yield* build(before, id, {
            placing: (p) => Effect.sync(() => void journal.set(id, p)),
          });
        yield* ticks;
        expect(journal.size).toBe(4);

        const agents = Agents.make("key", 1);

        yield* Effect.forEach(journal, ([id, p]) => agents.adopt(id, p), { discard: true });
        const back = { ...extra(12), running: [...journal.keys()] };
        yield* connect(agents, back);
        const agent = yield* connect(agents, back);
        const holding = Effect.map(agents.reservations, ([r]) => r?.jobs.map((j) => j.job));
        expect(yield* holding).toEqual(["b3", "b4"]);
        yield* say(agents, 11);
        yield* agents.exited(auth("builder"), "b3", 0);
        yield* builds(agents, "b5");
        expect(started(agent)).toEqual([]);
        yield* say(agents, 12);
        expect(started(agent)).toEqual(["b5"]);
        expect(yield* holding).toEqual(["b4", "b5"]);
      }),
    );

    it.effect("don't change which builds go first where there are none, as on a Mac", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { name: "m1", builds: 2, refusing: "disk" });

        for (const [id, project, expected] of [
          ["job", "A", 1],
          ["short", "A", 2],
          ["mid", "B", 200],
          ["long", "C", 2000],
        ] as const) {
          yield* Effect.forkChild(
            agents.run({ id, token: id }, "aarch64-darwin", {
              ...(id === "job" ? {} : { build: `/nix/store/${id}.drv` }),
              rank: { project, expected, run: 1 },
            }),
          );
          yield* ticks;
        }

        yield* agents.offer(auth("m1"), 1, null, null);
        yield* ticks;
        expect(started(agent)).toEqual(["short", "mid", "job"]);
      }),
    );
  });

  it.effect("starts no job beside others past the host's free memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 20 * GiB, pressure: 0 }));
      yield* job(agents, "a", 3 * GiB);
      yield* ticks;
      // a's 3 GiB and b's 3 GiB are more than the 5 GiB the host has free now.
      yield* offer(agents, { free: 5 * GiB, pressure: 0 });
      yield* job(agents, "b", 3 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      yield* offer(agents, { free: 6 * GiB, pressure: 0 });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("counts in full what a job reserved that its agent says no held memory of", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      // Sol's case, and every older agent's: 6 GiB available, a running job that reserved 4 GiB and holds it
      // only as page cache, which MemAvailable counts too. A 5 GiB job doesn't fit.
      const agent = yield* connect(agents, devHauke({ free: 6 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* job(agents, "b", 5 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      // An agent that couldn't read this job, though it read another.
      yield* offer(agents, { free: 6 * GiB, pressure: 0, held: { gone: 4 * GiB } });
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      expect(agents.usage()[0]).toMatchObject({ room: 0 });
    }),
  );

  it.effect("counts a running job's memory once: what it holds is gone from the free memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 9 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      // a took 3.5 of its 4 GiB, so 5.5 of the 9 GiB are left, of which it may still take 0.5.
      yield* offer(agents, { free: 5.5 * GiB, pressure: 0, held: { a: 3.5 * GiB } });
      yield* job(agents, "b", 5 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("keeps the rest of a job's expected peak free while it grows", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 9 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      // a took 1 GiB and may take 3 more of the 8 GiB left, so only 5 are free for others.
      yield* offer(agents, { free: 8 * GiB, pressure: 0, held: { a: 1 * GiB } });
      yield* job(agents, "b", 5.5 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
    }),
  );

  it.effect("counts all of a job that started after the agent last said its memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 9 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      yield* offer(agents, { free: 6 * GiB, pressure: 0, held: { a: 3 * GiB } });
      yield* job(agents, "b", 3 * GiB);
      yield* job(agents, "c", 3 * GiB);
      yield* ticks;
      // Of the 6 GiB, a may take 1 and b, not in the report, 3.
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("lets a job past its expected peak give no other job's room away", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 20 * GiB, pressure: 0 }));
      yield* job(agents, "a", 2 * GiB);
      yield* job(agents, "b", 4 * GiB);
      yield* ticks;
      // a holds 3 GiB more than it reserved, and b may still take 4 of the 6 GiB left.
      yield* offer(agents, { free: 6 * GiB, pressure: 0, held: { a: 5 * GiB, b: 0 } });
      yield* job(agents, "c", 3 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
      // a gave its memory back, but may take what it reserved again: 1.5 for a, 3 for b, and 3 for c.
      yield* offer(agents, { free: 7 * GiB, pressure: 0, held: { a: 0.5 * GiB, b: 1 * GiB } });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
      yield* offer(agents, { free: 7.5 * GiB, pressure: 0, held: { a: 0.5 * GiB, b: 1 * GiB } });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b", "c"]);
    }),
  );

  it.effect("takes no held memory from a report that is too old, or that no number is", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 9 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      yield* offer(agents, {
        free: 6 * GiB,
        pressure: 0,
        held: { a: Number.POSITIVE_INFINITY },
      });
      expect(agents.usage()[0]).toMatchObject({ room: 2 * GiB });
      yield* offer(agents, { free: 6 * GiB, pressure: 0, held: { a: 4 * GiB } });
      expect(agents.usage()[0]).toMatchObject({ room: 6 * GiB });
      yield* TestClock.adjust(HostMemory.freshFor + 1000);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      expect(agents.usage()[0]).toMatchObject({ room: 0, stale: true });
    }),
  );

  it.effect("starts nothing beside others while the host stalls, whatever its jobs hold", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 9 * GiB, pressure: 0 }));
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      yield* offer(agents, {
        free: 20 * GiB,
        pressure: HostMemory.pressureLimit,
        held: { a: 4 * GiB },
      });
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
    }),
  );

  /** An evaluation, and the job memory its agent gives it. */
  const evaluation = (
    agents: Agents.Agents["Service"],
    id: string,
    memory: number,
    evaluators = 4,
  ) =>
    Effect.gen(function* () {
      const given: Array<number | null> = [];

      yield* Effect.forkChild(
        agents.run({ id, token: id }, "aarch64-linux", {
          evaluation: true,
          memory,
          evaluators,
          assigned: (agent) => void given.push(agent.memory),
        }),
      );

      yield* ticks;

      return given;
    });

  it.effect("starts an evaluation beside two jobs once one evaluator fits, and the next job", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // 24 Dec, 10:27: 22 GiB available, two t3code shards that reserved 4.24 GiB each, fleet's evaluation.
      // It reserved the 12.3 GiB it had been let grow to, waited, and its drain kept every other job out.
      const agent = yield* connect(agents, {
        ...devHauke({ free: 14 * GiB, pressure: 0 }),
        evaluates: true,
      });

      yield* job(agents, "t3code-5", 4.24 * GiB);
      yield* job(agents, "t3code-6", 4.24 * GiB);
      yield* ticks;
      const given = yield* evaluation(agents, "fleet", Evaluators.memory);
      yield* job(agents, "small", 0.2 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["t3code-5", "t3code-6", "fleet", "small"]);
      expect(given).toEqual([Evaluators.memory]);
    }),
  );

  it.effect("gives a slot that comes free to an evaluation before jobs that waited longer", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // 24 Dec, 10:50: the 12 parts of an older t3code run's test-server took each slot as it came free, and
      // evaluations four projects waited for stood behind them.
      const agent = yield* connect(agents, {
        ...devHauke({ free: 14 * GiB, pressure: 0 }),
        slots: 1,
        evaluates: true,
      });

      yield* job(agents, "part-1", 4.24 * GiB);
      yield* ticks;
      yield* job(agents, "part-2", 4.24 * GiB);
      yield* job(agents, "part-3", 4.24 * GiB);
      yield* later("75 minutes");
      yield* evaluation(agents, "fleet", 0.4 * GiB);
      yield* agents.offer(auth("dev-hauke-tasks"), 1, { free: 14 * GiB, pressure: 0 });
      yield* agents.exited(auth("dev-hauke-tasks"), "part-1", 0);
      yield* ticks;
      expect(started(agent)).toEqual(["part-1", "fleet"]);
      yield* agents.exited(auth("dev-hauke-tasks"), "fleet", 0);
      yield* ticks;
      expect(started(agent)).toEqual(["part-1", "fleet", "part-2"]);

      // A background check's evaluation takes its turn like the check's other jobs.
      yield* Effect.forkChild(
        agents.run({ id: "check", token: "check" }, "aarch64-linux", {
          evaluation: true,
          memory: 0.4 * GiB,
          rank: { project: "", expected: 0, run: 0, background: true },
        }),
      );
      yield* ticks;
      yield* agents.offer(auth("dev-hauke-tasks"), 1, { free: 14 * GiB, pressure: 0 });
      yield* agents.exited(auth("dev-hauke-tasks"), "part-2", 0);
      yield* ticks;
      expect(started(agent).at(-1)).toBe("part-3");
    }),
  );

  it.effect("says who reserved an agent's memory and which waiting job it keeps room for", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, devHauke({ free: 6 * GiB, pressure: 0 }));
      // It would take its first job whatever its size.
      expect((yield* agents.reservations)[0]?.room).toBeNull();
      yield* job(agents, "a", 4 * GiB);
      yield* ticks;
      yield* job(agents, "b", 5 * GiB);
      yield* job(agents, "c", 1 * GiB);
      yield* ticks;
      expect(yield* agents.reservations).toEqual([
        {
          agent: "dev-hauke-tasks",
          live: true,
          free: 6 * GiB,
          // Neither what the first may still take nor what the second waits for is the next one's.
          room: -3 * GiB,
          jobs: [{ job: "a", bytes: 4 * GiB }],
          holds: [],
          drain: { job: "b", bytes: 5 * GiB },
          slots: { taken: 1, of: 4 },
          evaluations: null,
          stalls: false,
        },
      ]);

      // What the host said counts only while it is recent, though nothing was assigned since.
      yield* later(HostMemory.freshFor + 1000);
      expect((yield* agents.reservations)[0]?.free).toBeNull();
    }),
  );

  it.effect("gives an evaluation more evaluators only from room no other job waits for", () =>
    Effect.gen(function* () {
      const alone = Agents.make("key", 1);
      const host = { ...devHauke({ free: 17 * GiB, pressure: 0 }), evaluates: true };
      yield* connect(alone, host);
      // Each evaluator may hold `Evaluators.memory`, and is expected to hold 1 GiB.
      expect(yield* evaluation(alone, "e", GiB)).toEqual([3 * Evaluators.memory]);
      expect(alone.usage()[0]?.room).toBe(14 * GiB);

      // One of too few attributes to share out takes no room it couldn't use.
      const few = Agents.make("key", 1);
      yield* connect(few, host);
      expect(yield* evaluation(few, "e", GiB, 1)).toEqual([Evaluators.memory]);
      expect(few.usage()[0]?.room).toBe(16 * GiB);

      const shared = Agents.make("key", 1);
      const agent = yield* connect(shared, { ...host, slots: 1 });
      yield* job(shared, "running", GiB);
      yield* ticks;
      const given = yield* evaluation(shared, "e", GiB);
      yield* job(shared, "waiting", GiB);
      yield* ticks;
      yield* shared.offer(auth("dev-hauke-tasks"), 2, { free: 17 * GiB, pressure: 0 });
      yield* ticks;
      expect(started(agent)).toEqual(["running", "e"]);
      expect(given).toEqual([Evaluators.memory]);
    }),
  );

  it.effect("starts no job beside others while the host stalls on memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 20 * GiB, pressure: 12 }));
      yield* job(agents, "a", 1 * GiB);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      yield* offer(agents, { free: 20 * GiB, pressure: 3 });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("lets the host's memory, not its reach, say how many jobs run", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // The tower: 3 slots and a reach of 5.6 GiB. Three jobs of `each` reserve 7.5 GiB, which an idle
      // tower has free.
      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 3,
        memory: 4 * GiB,
        each: 2.5 * GiB,
        headroom: 4 * GiB,
        reach: 5.5625 * GiB,
        room: { free: 9 * GiB, pressure: 0 },
      });

      for (const id of ["a", "b", "c"]) yield* job(agents, id);
      yield* ticks;
      expect(started(tower)).toEqual(["a", "b", "c"]);
      // Its reach, not the floor an older controller fills, places jobs.
      expect(agents.usage()[0]).toMatchObject({ memory: 5.5625 * GiB });
    }),
  );

  it.effect("reserves a job's whole expected peak, whatever its reach", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // Sol's case: the tower, 8 GiB free beyond its headroom, a 2 GiB job, then an 8 GiB one, which its
      // 5.6 GiB reach once cut down to fit.
      const tower = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 3,
        memory: 4 * GiB,
        each: 2.5 * GiB,
        headroom: 4 * GiB,
        reach: 5.5625 * GiB,
        room: { free: 8 * GiB, pressure: 0 },
      });

      yield* job(agents, "a", 2 * GiB);
      yield* job(agents, "b", 8 * GiB);
      yield* ticks;
      expect(started(tower)).toEqual(["a"]);
    }),
  );

  it.effect(
    "says the room its host's memory has, and apart from it, that it takes its first job",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // The tower, idle, with 9 GiB free beyond its headroom and a reach of 5.6 GiB.
        yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 3,
          memory: 4 * GiB,
          each: 2.5 * GiB,
          headroom: 4 * GiB,
          reach: 5.5625 * GiB,
          room: { free: 9 * GiB, pressure: 0 },
        });
        expect(agents.usage()[0]).toMatchObject({ room: 9 * GiB, first: true });

        yield* job(agents, "a", 8 * GiB);
        yield* ticks;
        expect(agents.usage()[0]).toMatchObject({ room: 1 * GiB, first: false });
      }),
  );

  it.effect("reserves all of its room for a job it has nothing to size by, which runs alone", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      // Sol's case: no estimate, no `each` and no `memory`, and the host stalls: its room is 0.
      yield* connect(agents, {
        name: "dev-hauke-tasks",
        platform: "x86_64-linux",
        slots: 4,
        headroom: 8 * GiB,
        room: { free: 20 * GiB, pressure: 80 },
      });
      yield* job(agents, "a");
      yield* ticks;
      const usage = agents.usage()[0]!;
      expect(usage).toMatchObject({ room: 0, first: false, stale: false });
      // So a spill, which checks the job's reservation against the room, doesn't place a second one.
      expect(Agents.reservation(usage, null)).toBeGreaterThan(usage.room!);
    }),
  );

  it.effect("says when its room is unknown, apart from a sample with no room", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, devHauke(null));
      yield* job(agents, "a", 1 * GiB);
      yield* ticks;
      expect(agents.usage()[0]).toMatchObject({ room: 0, stale: true });
    }),
  );

  it.effect("admits by its host's memory without a memory or reach of its own", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const agent = yield* connect(agents, {
        name: "dev-hauke-tasks",
        platform: "x86_64-linux",
        slots: 4,
        headroom: 8 * GiB,
        room: { free: 20 * GiB, pressure: 80 },
      });

      yield* job(agents, "a", 1 * GiB);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
    }),
  );

  it.effect("takes only its first job while it can't read its host's memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke(null));
      yield* job(agents, "a", 1 * GiB);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      yield* offer(agents, { free: 20 * GiB, pressure: 0 });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("takes only its first job once what it said of its host's memory is old", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, devHauke({ free: 20 * GiB, pressure: 0 }));
      yield* job(agents, "a", 1 * GiB);
      yield* ticks;
      // Its reports stopped: 31 s later the 20 GiB it said no longer count.
      yield* later(HostMemory.freshFor + 1000);
      yield* job(agents, "b", 1 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual(["a"]);
      yield* offer(agents, { free: 20 * GiB, pressure: 0 });
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );

  it.effect("grants one hold whatever the host holds, and another only beside it with room", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const name = "dev-hauke-tasks";
      // No worker runs; the drill and host-deploys each hold 5.5 GiB of the 8 GiB the host has free.
      const agent = yield* connect(agents, devHauke({ free: 8 * GiB, pressure: 0 }));
      const granted: Array<string> = [];
      const reasons: Array<string> = [];
      const release = { drill: Deferred.makeUnsafe<void>(), deploys: Deferred.makeUnsafe<void>() };

      for (const label of ["drill", "deploys"] as const)
        yield* Effect.forkChild(
          Effect.scoped(
            agents
              .hold(name, 5.5 * GiB, {
                label,
                onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
              })
              .pipe(
                Effect.andThen(Effect.sync(() => void granted.push(label))),
                Effect.andThen(Deferred.await(release[label])),
              ),
          ),
        );
      yield* ticks;
      expect(granted).toEqual(["drill"]);
      expect(reasons).toEqual([
        "5.5 GiB of dev-hauke-tasks's host, which has 2.5 GiB free beside its work",
      ]);

      // Granted holds count as work on the host, so a job waits beside the drill too.
      yield* job(agents, "a", 3 * GiB);
      yield* ticks;
      expect(started(agent)).toEqual([]);

      yield* Deferred.succeed(release.drill, undefined);
      yield* ticks;
      expect(granted).toEqual(["drill", "deploys"]);
    }),
  );

  it.effect("an agent without a headroom goes by its memory alone", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      const agent = yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 3,
        memory: 5 * GiB,
        each: 2.5 * GiB,
        // An older Calder's agent ignores what it doesn't know, and a room it sends counts for nothing.
        room: { free: 0, pressure: 90 },
      });

      for (const id of ["a", "b", "c"]) yield* job(agents, id);
      yield* ticks;
      expect(started(agent)).toEqual(["a", "b"]);
    }),
  );
});

describe("a hold on an agent's memory", () => {
  const GiB = 1024 ** 3;

  /** A build's hold, such as a drill's on the agent that shares its builder, that lasts until `release`. */
  const holding = (
    agents: Agents.Agents["Service"],
    agent: string,
    bytes: number,
    options: { readonly label?: string; readonly running?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const granted = { value: false };
      const reasons: Array<string> = [];
      const done = yield* Deferred.make<void>();

      yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            yield* agents.hold(agent, bytes, {
              ...options,
              onWaiting: (reason) => Effect.sync(() => reasons.push(reason)),
            });
            granted.value = true;
            yield* Deferred.await(done);
          }),
        ),
      );
      yield* ticks;

      return {
        granted,
        reasons,
        release: Deferred.succeed(done, undefined).pipe(Effect.andThen(ticks)),
      };
    });

  const started = (orders: ReadonlyArray<AgentOrder>) =>
    orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

  it.effect(
    "waits for room beside the agent's jobs, and no job takes that room while it waits",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { name: "tasks", slots: 3, memory: 7.5 * GiB });

        const job = (id: string, memory: number) =>
          Effect.forkChild(agents.run({ id, token: id }, "aarch64-darwin", { memory }));

        yield* job("a", 4 * GiB);
        yield* ticks;

        const drill = yield* holding(agents, "tasks", 5.5 * GiB, {
          label: "fleet-1 rebuild-drill",
        });

        expect(drill.granted.value).toBe(false);
        expect(drill.reasons).toEqual([
          "5.5 GiB of tasks's memory: 4.0 GiB of 7.5 GiB held by 1 job",
        ]);

        // b would fit beside a, but not beside a and the drill, and the room others read says so.
        expect(agents.usage()[0]).toMatchObject({ room: 0 });
        yield* job("b", 2 * GiB);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["a"]);

        // Once a exits, the drill holds its memory and b takes what it leaves.
        yield* agents.exited(auth("tasks"), "a", 0);
        yield* ticks;
        expect(drill.granted.value).toBe(true);
        expect(started(agent.orders)).toEqual(["a", "b"]);
        expect(agents.usage()[0]).toMatchObject({ room: 0 });

        yield* drill.release;
        expect(agents.usage()[0]).toMatchObject({ room: 5.5 * GiB });
      }),
  );

  it.effect("two that don't fit together take turns, and a later one doesn't overtake", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "tasks", slots: 3, memory: 7.5 * GiB });
      const first = yield* holding(agents, "tasks", 5.5 * GiB, { label: "fleet-1 rebuild-drill" });
      const second = yield* holding(agents, "tasks", 5.5 * GiB, { label: "fleet-2 rebuild-drill" });
      const small = yield* holding(agents, "tasks", 1 * GiB, { label: "fleet-3 small" });
      expect([first.granted.value, second.granted.value, small.granted.value]).toEqual([
        true,
        false,
        false,
      ]);
      expect(second.reasons).toEqual([
        "5.5 GiB of tasks's memory: 5.5 GiB of 7.5 GiB held by fleet-1 rebuild-drill",
      ]);
      expect(small.reasons).toEqual([
        "1.0 GiB of tasks's memory: 5.5 GiB of 7.5 GiB held by fleet-1 rebuild-drill; after fleet-2 rebuild-drill",
      ]);

      yield* first.release;
      expect([second.granted.value, small.granted.value]).toEqual([true, true]);
    }),
  );

  it.effect("for work that already runs, takes its memory at once, fitting or not", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { name: "tasks", slots: 3, memory: 7.5 * GiB });
      yield* Effect.forkChild(
        agents.run({ id: "a", token: "a" }, "aarch64-darwin", { memory: 4 * GiB }),
      );
      yield* ticks;
      const adopted = yield* holding(agents, "tasks", 5.5 * GiB, { running: true });
      expect(adopted.granted.value).toBe(true);
      expect(agents.usage()[0]).toMatchObject({ room: 0 });

      // Nothing else gets the agent until enough has left.
      yield* Effect.forkChild(
        agents.run({ id: "b", token: "b" }, "aarch64-darwin", { memory: 1 * GiB }),
      );
      yield* ticks;
      expect(started(agent.orders)).toEqual(["a"]);
    }),
  );

  it.effect(
    "waits for an agent the controller hasn't seen, and one without memory grants it at once",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const hold = yield* holding(agents, "tasks", 5.5 * GiB);
        expect(hold.granted.value).toBe(false);
        expect(hold.reasons).toEqual(["tasks to connect"]);
        yield* connect(agents, { name: "tasks", slots: 1 });
        expect(hold.granted.value).toBe(true);

        // Its size follows the memory the agent says it has now.
        yield* connect(agents, { name: "tasks", slots: 1, memory: 7.5 * GiB });
        expect(agents.usage()[0]).toMatchObject({ room: 2 * GiB });
      }),
  );

  it.effect("waits for an agent that is away, whose lost workers may still hold its memory", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const before = yield* connect(agents, { name: "tasks", slots: 3, memory: 8 * GiB });
      yield* Effect.forkChild(
        agents.run({ id: "a", token: "a" }, "aarch64-darwin", { memory: 4 * GiB }),
      );
      yield* ticks;
      yield* Fiber.interrupt(before.fiber);
      // Past the reconnect grace, its job counts as lost here.
      yield* TestClock.adjust("6 minutes");
      yield* ticks;

      const hold = yield* holding(agents, "tasks", 5 * GiB);
      expect(hold.granted.value).toBe(false);
      expect(hold.reasons).toEqual(["tasks to connect"]);

      yield* connect(agents, { name: "tasks", slots: 3, memory: 8 * GiB });
      expect(hold.granted.value).toBe(true);
    }),
  );

  it.effect("waits while the agent runs a worker the controller doesn't know", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "tasks", slots: 3, memory: 7.5 * GiB, running: ["old"] });
      const hold = yield* holding(agents, "tasks", 5.5 * GiB);
      expect(hold.granted.value).toBe(false);
      expect(hold.reasons).toEqual(["tasks to stop a worker"]);

      yield* agents.exited(auth("tasks"), "old", 0);
      yield* ticks;
      expect(hold.granted.value).toBe(true);
    }),
  );

  /** An evaluation that waits for an evaluator agent, with what it was told it waits for. */
  const evaluating = (agents: Agents.Agents["Service"], id: string, within?: Duration.Input) =>
    Effect.gen(function* () {
      const reasons: Array<string> = [];

      const fiber = yield* Effect.forkChild(
        agents.run({ id, token: id }, "x86_64-linux", {
          evaluation: true,
          ...(within === undefined ? {} : { within }),
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        }),
      );

      yield* ticks;

      return { reasons, fiber };
    });

  /** dev-hauke: the task agent whose memory a drill holds, and the evaluator beside it. */
  const devHauke = (agents: Agents.Agents["Service"], evaluatorSlots = 1) =>
    Effect.gen(function* () {
      const tasks = yield* connect(agents, {
        name: "dev-hauke-tasks",
        platform: "x86_64-linux",
        slots: 3,
        memory: 7.5 * GiB,
        host: "dev-hauke",
      });

      const evaluator = yield* connect(agents, {
        name: "dev-hauke",
        platform: "x86_64-linux",
        slots: evaluatorSlots,
        evaluator: true,
        host: "dev-hauke",
      });

      return { tasks, evaluator };
    });

  it.effect(
    "waits for the evaluation on its agent's host to end, and that host's evaluator starts none until it is released",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { tasks, evaluator } = yield* devHauke(agents, 2);
        const first = yield* evaluating(agents, "eval-1");
        expect(started(evaluator.orders)).toEqual(["eval-1"]);

        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB, {
          label: "fleet-1 rebuild-drill",
        });

        expect(drill.granted.value).toBe(false);
        expect(drill.reasons).toEqual([
          "the evaluations on dev-hauke-tasks's host to end: dev-hauke's running one",
        ]);

        // The evaluator's second slot stays free, and an evaluation waiting for it hears why.
        const second = yield* evaluating(agents, "eval-2", "2 minutes");

        const why =
          "an agent with room to evaluate it; dev-hauke waits for fleet-1 rebuild-drill on its host";

        expect(second.reasons).toEqual([why]);

        yield* agents.exited(auth("dev-hauke"), "eval-1", 0);
        yield* ticks;
        expect(yield* Fiber.join(first.fiber)).toBe(0);
        expect(drill.granted.value).toBe(true);
        expect(started(evaluator.orders)).toEqual(["eval-1"]);

        // A job that fits beside the drill still runs.
        yield* Effect.forkChild(
          agents.run({ id: "job", token: "job" }, "x86_64-linux", { memory: 2 * GiB }),
        );
        yield* ticks;
        expect(started(tasks.orders)).toEqual(["job"]);

        // The drill counts as the evaluator's progress, so the evaluation doesn't give up on it after two minutes.
        yield* later("5 minutes");
        expect(second.fiber.pollUnsafe()).toBeUndefined();

        yield* drill.release;
        expect(started(evaluator.orders)).toEqual(["eval-1", "eval-2"]);
        expect(second.reasons).toEqual([why]);
      }),
  );

  it.effect(
    "an evaluator on another host, or one that doesn't say its host, evaluates beside it",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);

        yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 3,
          memory: 7.5 * GiB,
          host: "dev-hauke",
        });

        const elsewhere = yield* connect(agents, {
          name: "srv-2",
          platform: "x86_64-linux",
          evaluator: true,
          host: "srv-2",
        });

        const older = yield* connect(agents, {
          name: "old",
          platform: "x86_64-linux",
          evaluator: true,
        });

        yield* evaluating(agents, "a");
        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
        expect(drill.granted.value).toBe(true);
        yield* evaluating(agents, "b");
        expect([...started(elsewhere.orders), ...started(older.orders)]).toEqual(["a", "b"]);
      }),
  );

  it.effect("keeps the evaluations waiting for 15 minutes from when it was granted", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* devHauke(agents);
      yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
      const waiting = yield* evaluating(agents, "late", "2 minutes");
      yield* later("14 minutes");
      expect(waiting.fiber.pollUnsafe()).toBeUndefined();
      yield* later("3 minutes");
      expect(yield* Fiber.join(waiting.fiber)).toBe(-2);
    }),
  );

  it.effect(
    "takes turns with the evaluations by when they asked, so back-to-back holds don't starve them",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { evaluator } = yield* devHauke(agents);
        const first = yield* holding(agents, "dev-hauke-tasks", 1 * GiB, { label: "first" });
        const late = yield* evaluating(agents, "late");
        const second = yield* holding(agents, "dev-hauke-tasks", 1 * GiB, { label: "second" });
        expect([first.granted.value, second.granted.value]).toEqual([true, false]);
        expect(second.reasons).toEqual([
          "the evaluations on dev-hauke-tasks's host to end: 1 that asked first",
        ]);

        // Once the first is released, the evaluation that asked before the second goes first.
        yield* first.release;
        expect(started(evaluator.orders)).toEqual(["late"]);
        expect(second.granted.value).toBe(false);
        yield* agents.exited(auth("dev-hauke"), "late", 0);
        yield* ticks;
        expect(yield* Fiber.join(late.fiber)).toBe(0);
        expect(second.granted.value).toBe(true);
      }),
  );

  it.effect(
    "waits for an evaluation for 45 minutes from its start, after which it counts as hung",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* devHauke(agents);
        yield* evaluating(agents, "hung");
        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
        yield* later("44 minutes");
        expect(drill.granted.value).toBe(false);
        yield* later("1 minute");
        expect(drill.granted.value).toBe(true);
      }),
  );

  it.effect("doesn't wait for one that asked first and stopped waiting", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* devHauke(agents);
      yield* holding(agents, "dev-hauke-tasks", 1 * GiB);
      const late = yield* evaluating(agents, "late");
      const second = yield* holding(agents, "dev-hauke-tasks", 1 * GiB);
      expect(second.granted.value).toBe(false);
      yield* Fiber.interrupt(late.fiber);
      yield* later("15 seconds");
      expect(second.granted.value).toBe(true);
    }),
  );

  it.effect(
    "doesn't wait for those that asked first while no evaluator on its host takes jobs",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* devHauke(agents, 0);
        yield* evaluating(agents, "early");
        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
        expect(drill.granted.value).toBe(true);
      }),
  );

  it.effect(
    "adopted at the start, holds back every evaluator until its agent says which host it is on",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB, { running: true });

        const elsewhere = yield* connect(agents, {
          name: "srv-2",
          platform: "x86_64-linux",
          evaluator: true,
          host: "srv-2",
        });

        yield* evaluating(agents, "a");
        expect(started(elsewhere.orders)).toEqual([]);

        yield* connect(agents, {
          name: "dev-hauke-tasks",
          platform: "x86_64-linux",
          slots: 3,
          memory: 7.5 * GiB,
          host: "dev-hauke",
        });

        expect(started(elsewhere.orders)).toEqual(["a"]);
      }),
  );

  it.effect(
    "tells a job of agents that connect together one reason at a time, the newest last",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const gate = yield* Deferred.make<void>();
        const written: Array<string> = [];

        // Each agent's only slot goes to one of these.
        for (const id of ["first", "second"])
          yield* Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux"));

        yield* Effect.forkChild(
          agents.run({ id: "waits", token: "waits" }, "x86_64-linux", {
            onWaiting: (reason) =>
              Effect.gen(function* () {
                // The first agent's write is slow, so the second agent connects meanwhile.
                if (reason.includes("a1") && !reason.includes("a2")) yield* Deferred.await(gate);

                written.push(reason);
              }),
          }),
        );
        yield* ticks;

        yield* connect(agents, { name: "a1", platform: "x86_64-linux" });
        yield* connect(agents, { name: "a2", platform: "x86_64-linux" });
        yield* Deferred.succeed(gate, undefined);
        yield* ticks;

        expect(written).toEqual([
          "an agent of x86_64-linux to take it",
          "a slot of a1",
          "a slot of a1 or a2",
        ]);
      }),
  );

  it.effect("is granted whatever another hold's waiting reason does", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* devHauke(agents);
      yield* evaluating(agents, "hung");
      const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
      // The next hold's callback doesn't return once its reason changes, at the drill's grant.
      const stuck = yield* Deferred.make<void>();
      let told = 0;

      yield* Effect.forkChild(
        Effect.scoped(
          agents.hold("dev-hauke-tasks", 5.5 * GiB, {
            onWaiting: () => (told++ === 0 ? Effect.void : Deferred.await(stuck)),
          }),
        ),
      );

      yield* ticks;
      yield* later("45 minutes");
      expect(drill.granted.value).toBe(true);
      expect(told).toBe(2);
      yield* Deferred.succeed(stuck, undefined);
    }),
  );

  /** The nightly audit's evaluation, which nothing waits for. */
  const auditing = (agents: Agents.Agents["Service"], id = "audit") =>
    Effect.forkChild(
      agents.run({ id, token: id }, "x86_64-linux", { evaluation: true, background: true }),
    ).pipe(Effect.tap(() => ticks));

  const exited = (agents: Agents.Agents["Service"], job: string, code: number) =>
    agents.exited(auth("dev-hauke"), job, code).pipe(Effect.andThen(ticks));

  describe("in the background", () => {
    it.effect(
      "runs while nothing else waits, and stops for the first evaluation that would wait for it",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const { evaluator } = yield* devHauke(agents);
          const audit = yield* auditing(agents);
          expect(started(evaluator.orders)).toEqual(["audit"]);

          const run = yield* evaluating(agents, "fleet-1");
          expect(evaluator.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });
          expect(started(evaluator.orders)).toEqual(["audit"]);

          yield* exited(agents, "audit", 143);
          expect(yield* Fiber.join(audit)).toBe(143);
          expect(started(evaluator.orders)).toEqual(["audit", "fleet-1"]);
          yield* exited(agents, "fleet-1", 0);
          expect(yield* Fiber.join(run.fiber)).toBe(0);
        }),
    );

    it.effect(
      "stops for a task that waits for its agent, and only where the task would run without it",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);

          // Since 6 Dec every agent with room evaluates, and the audit takes tower's only slot.
          const tower = yield* connect(agents, {
            name: "tower",
            platform: "x86_64-linux",
            evaluates: true,
            pools: ["trusted", "default-branch"],
          });

          const audit = yield* auditing(agents);
          expect(started(tower.orders)).toEqual(["audit"]);

          // m1's task can't run on tower anyway: the audit goes on.
          yield* Effect.forkChild(agents.run({ id: "mac", token: "mac" }, "aarch64-darwin"));
          yield* ticks;
          expect(tower.orders.map((o) => o._tag)).toEqual(["Start"]);

          const task = yield* Effect.forkChild(
            agents.run({ id: "test", token: "test" }, "x86_64-linux"),
          );

          yield* ticks;
          expect(tower.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });

          yield* agents.exited(auth("tower"), "audit", 143).pipe(Effect.andThen(ticks));
          expect(yield* Fiber.join(audit)).toBe(143);
          expect(started(tower.orders)).toEqual(["audit", "test"]);
          yield* agents.exited(auth("tower"), "test", 0).pipe(Effect.andThen(ticks));
          expect(yield* Fiber.join(task)).toBe(0);
        }),
    );

    it.effect("waits behind every other evaluation, also those that asked after it", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { evaluator } = yield* devHauke(agents);
        yield* evaluating(agents, "a");
        const audit = yield* auditing(agents);
        yield* evaluating(agents, "b");
        yield* exited(agents, "a", 0);
        expect(started(evaluator.orders)).toEqual(["a", "b"]);
        yield* exited(agents, "b", 0);
        expect(started(evaluator.orders)).toEqual(["a", "b", "audit"]);
        yield* exited(agents, "audit", 0);
        expect(yield* Fiber.join(audit)).toBe(0);
      }),
    );

    it.effect("stops for a hold on its host, and starts none while a hold holds", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { evaluator } = yield* devHauke(agents);
        yield* auditing(agents);
        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);
        expect(evaluator.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });
        expect(drill.granted.value).toBe(false);
        yield* exited(agents, "audit", 143);
        expect(drill.granted.value).toBe(true);

        const again = yield* auditing(agents, "again");
        expect(started(evaluator.orders)).toEqual(["audit"]);
        yield* drill.release;
        expect(started(evaluator.orders)).toEqual(["audit", "again"]);
        yield* exited(agents, "again", 0);
        expect(yield* Fiber.join(again)).toBe(0);
      }),
    );

    it.effect("is no evaluation that asked first to a hold", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const { evaluator } = yield* devHauke(agents);
        yield* evaluating(agents, "a");
        yield* auditing(agents);
        const drill = yield* holding(agents, "dev-hauke-tasks", 5.5 * GiB);

        expect(drill.reasons).toEqual([
          "the evaluations on dev-hauke-tasks's host to end: dev-hauke's running one",
        ]);

        yield* exited(agents, "a", 0);
        expect(drill.granted.value).toBe(true);
        expect(started(evaluator.orders)).toEqual(["a"]);
        yield* drill.release;
        expect(started(evaluator.orders)).toEqual(["a", "audit"]);
      }),
    );
  });
});

describe("agents that evaluate beside their jobs", () => {
  const GiB = 1024 ** 3;

  const started = (orders: ReadonlyArray<AgentOrder>) =>
    orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

  const pools: ReadonlyArray<Pool> = ["pr", "fork", "trusted", "default-branch"];

  /** dev-hauke's task agent, which evaluates too, with the drill's room. */
  const tasks = (agents: Agents.Agents["Service"]) =>
    connect(agents, {
      name: "dev-hauke-tasks",
      platform: "x86_64-linux",
      slots: 3,
      memory: 7.5 * GiB,
      each: 2.5 * GiB,
      evaluates: true,
      pools,
      host: "dev-hauke",
    });

  const evaluation = (
    agents: Agents.Agents["Service"],
    id: string,
    options: {
      readonly pool?: Pool;
      readonly memory?: number;
      readonly within?: Duration.Input;
    } = {},
  ) =>
    Effect.gen(function* () {
      const reasons: Array<string> = [];

      const fiber = yield* Effect.forkChild(
        agents.run({ id, token: id }, "aarch64-linux", {
          evaluation: true,
          pool: options.pool ?? "pr",
          memory: options.memory ?? 5 * GiB,
          ...(options.within === undefined ? {} : { within: options.within }),
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        }),
      );

      yield* ticks;

      return { reasons, fiber };
    });

  const task = (agents: Agents.Agents["Service"], id: string, memory: number) =>
    Effect.forkChild(
      agents.run({ id, token: id }, "x86_64-linux", { memory, pool: "pr", also: ["x86_64-linux"] }),
    );

  it.effect(
    "takes a pull request's evaluation into its sandboxed unit, holding its expected memory, and tasks fit beside it",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);
        const pr = yield* evaluation(agents, "eval-1");

        expect(agent.orders).toEqual([
          {
            _tag: "Start",
            job: "eval-1",
            token: "eval-1",
            pool: "pr",
            egress: { allow: [], allowPrivate: [] },
            evaluation: true,
          },
        ]);
        expect(agents.usage().find((a) => a.name === "dev-hauke-tasks")).toMatchObject({
          evaluates: true,
          evaluator: false,
          room: 2.5 * GiB,
        });

        // A task of 2 GiB fits beside it; one of 3 doesn't.
        yield* task(agents, "small", 2 * GiB);
        yield* task(agents, "large", 3 * GiB);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["eval-1", "small"]);

        yield* agents.exited(auth("dev-hauke-tasks"), "eval-1", 0);
        yield* ticks;
        expect(yield* Fiber.join(pr.fiber)).toBe(0);
        expect(started(agent.orders)).toEqual(["eval-1", "small", "large"]);
      }),
  );

  it.effect(
    "the oldest evaluation no agent has room for keeps it on the roomiest one it fits whole, and runs on a smaller one too",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);

        const tower = yield* connect(agents, {
          name: "tower",
          platform: "x86_64-linux",
          slots: 2,
          memory: 4.5 * GiB,
          each: 2.5 * GiB,
          evaluates: true,
          pools,
        });

        // A task on each agent leaves neither room for a fleet evaluation.
        yield* task(agents, "t1", 6 * GiB);
        yield* task(agents, "t2", 3 * GiB);
        yield* ticks;
        expect([started(agent.orders), started(tower.orders)]).toEqual([["t1"], ["t2"]]);

        const first = yield* evaluation(agents, "eval-1", { memory: 6 * GiB });
        const second = yield* evaluation(agents, "eval-2", { memory: 6 * GiB });
        expect([first.reasons, second.reasons]).toEqual([
          ["an agent with room to evaluate it"],
          ["an agent with room to evaluate it"],
        ]);

        // The first keeps its room on dev-hauke-tasks, which holds all of it, so no task takes that; the
        // tower's goes on taking tasks.
        expect(agents.usage().find((a) => a.name === "dev-hauke-tasks")?.room).toBe(0);
        yield* task(agents, "t3", 1 * GiB);
        yield* ticks;
        expect([started(agent.orders), started(tower.orders)]).toEqual([["t1"], ["t2", "t3"]]);

        yield* agents.exited(auth("dev-hauke-tasks"), "t1", 0);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["t1", "eval-1"]);

        // The second runs on the tower once it's free, holding all of its memory, the most it may there.
        yield* agents.exited(auth("tower"), "t2", 0);
        yield* agents.exited(auth("tower"), "t3", 0);
        yield* ticks;
        expect(started(tower.orders)).toEqual(["t2", "t3", "eval-2"]);
        const room = (name: string) => agents.usage().find((a) => a.name === name)?.room;
        expect([room("dev-hauke-tasks"), room("tower")]).toEqual([1.5 * GiB, 0]);
        expect(first.fiber.pollUnsafe()).toBeUndefined();
      }),
  );

  it.effect("takes evaluations of the pools it runs only, and goes to a Linux agent first", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      // m1 runs pull requests' jobs and the default branch's, not other branches' trusted ones.
      const mac = yield* connect(agents, {
        name: "m1",
        platform: "aarch64-darwin",
        slots: 2,
        memory: 8 * GiB,
        evaluates: true,
        pools: ["pr", "default-branch"],
      });

      // No agent around takes another branch's trusted evaluation, so the controller evaluates it at once
      // instead of waiting behind m1's jobs.
      const early = yield* evaluation(agents, "early", { pool: "trusted" });
      expect(yield* Fiber.join(early.fiber)).toBe(-2);
      const main = yield* evaluation(agents, "main", { pool: "default-branch" });
      expect(started(mac.orders)).toEqual(["main"]);

      const agent = yield* tasks(agents);
      yield* evaluation(agents, "trusted", { pool: "trusted" });
      expect(started(agent.orders)).toEqual(["trusted"]);

      // With room on both, the Linux agent, which records what the evaluation read, goes first.
      yield* evaluation(agents, "pr", { pool: "pr", memory: 1 * GiB });
      expect(started(agent.orders)).toEqual(["trusted", "pr"]);
      yield* agents.exited(auth("m1"), "main", 0);
      expect(yield* Fiber.join(main.fiber)).toBe(0);
    }),
  );

  it.effect(
    "an evaluation waits behind the agent's tasks instead of giving up, since their end leaves it room",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);
        yield* task(agents, "long", 4 * GiB);
        yield* ticks;
        const waiting = yield* evaluation(agents, "eval", { within: "2 minutes" });
        yield* later("10 minutes");
        expect(waiting.fiber.pollUnsafe()).toBeUndefined();
        yield* agents.exited(auth("dev-hauke-tasks"), "long", 0);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["long", "eval"]);
      }),
  );

  it.effect(
    "an evaluation waits through a short absence only of agents that take its pool's evaluations",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // dev-hauke's dedicated evaluator, which takes no pull request's, stays.
        yield* connect(agents, { name: "dev-hauke", platform: "x86_64-linux", evaluator: true });
        const agent = yield* tasks(agents);
        yield* agents.exited(auth("dev-hauke-tasks"), "none", 0);
        yield* Fiber.interrupt(agent.fiber);
        yield* ticks;

        // dev-hauke-tasks dropped for a moment: a pull request's evaluation waits for it.
        const pr = yield* evaluation(agents, "pr", { pool: "pr" });
        expect(pr.fiber.pollUnsafe()).toBeUndefined();
        const back = yield* tasks(agents);
        expect(started(back.orders)).toEqual(["pr"]);

        // A fork's never waits for an agent that runs no fork's job.
        const alone = Agents.make("key", 1);

        const prOnly = yield* connect(alone, {
          name: "pr-only",
          platform: "x86_64-linux",
          slots: 1,
          memory: 4 * GiB,
          evaluates: true,
          pools: ["pr"],
        });

        yield* Fiber.interrupt(prOnly.fiber);
        yield* ticks;
        const fork = yield* evaluation(alone, "fork", { pool: "fork" });
        expect(yield* Fiber.join(fork.fiber)).toBe(-2);
        expect(yield* alone.evaluating("pr")).toBe(true);
      }),
  );

  /** A build's hold on the agent, such as the drill's, granted or not, until `release`. */
  const holding = (agents: Agents.Agents["Service"], bytes: number) =>
    Effect.gen(function* () {
      const hold = { granted: false, reasons: [] as Array<string> };
      const release = yield* Deferred.make<void>();

      yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            yield* agents.hold("dev-hauke-tasks", bytes, {
              label: "fleet-1 rebuild-drill",
              onWaiting: (r) => Effect.sync(() => void hold.reasons.push(r)),
            });
            hold.granted = true;
            yield* Deferred.await(release);
          }),
        ),
      );
      yield* ticks;

      return { hold, release: Deferred.succeed(release, undefined).pipe(Effect.andThen(ticks)) };
    });

  it.effect(
    "an evaluation that asked before a hold isn't kept from the room the hold waits for",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);
        yield* task(agents, "t", 2 * GiB);
        yield* ticks;
        const whole = yield* evaluation(agents, "eval", { memory: 7.5 * GiB });
        const { hold } = yield* holding(agents, 4 * GiB);
        expect(hold.granted).toBe(false);

        yield* agents.exited(auth("dev-hauke-tasks"), "t", 0);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["t", "eval"]);
        expect(hold.granted).toBe(false);

        yield* agents.exited(auth("dev-hauke-tasks"), "eval", 0);
        yield* ticks;
        expect(yield* Fiber.join(whole.fiber)).toBe(0);
        expect(hold.granted).toBe(true);
      }),
  );

  it.effect("no background evaluation starts on a host whose hold waits for room", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* tasks(agents);
      yield* task(agents, "t", 4 * GiB);
      yield* ticks;
      const { hold } = yield* holding(agents, 5.5 * GiB);
      expect(hold.granted).toBe(false);

      yield* Effect.forkChild(
        agents.run({ id: "audit", token: "audit" }, "aarch64-linux", {
          evaluation: true,
          background: true,
          pool: "default-branch",
          memory: 1 * GiB,
        }),
      );

      yield* later("1 minute");
      expect(agent.orders.map((o) => `${o._tag} ${o.job}`)).toEqual(["Start t"]);
    }),
  );

  it.effect(
    "a hold that waits for an agent never seen keeps no background evaluation elsewhere",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);

        yield* Effect.forkChild(
          Effect.scoped(agents.hold("ghost", 5.5 * GiB, { label: "fleet-1 rebuild-drill" })),
        );

        yield* ticks;

        yield* Effect.forkChild(
          agents.run({ id: "audit", token: "audit" }, "aarch64-linux", {
            evaluation: true,
            background: true,
            pool: "default-branch",
            memory: 1 * GiB,
          }),
        );

        yield* ticks;
        expect(started(agent.orders)).toEqual(["audit"]);
      }),
  );

  it.effect("a hold stops a background evaluation that holds the room it waits for", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* tasks(agents);

      const audit = yield* Effect.forkChild(
        agents.run({ id: "audit", token: "audit" }, "aarch64-linux", {
          evaluation: true,
          background: true,
          pool: "default-branch",
          memory: 6 * GiB,
        }),
      );

      yield* ticks;
      expect(started(agent.orders)).toEqual(["audit"]);
      const { hold } = yield* holding(agents, 5.5 * GiB);
      expect(agent.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });
      expect(hold.reasons).toEqual(["dev-hauke-tasks to stop a worker"]);

      yield* agents.exited(auth("dev-hauke-tasks"), "audit", -1);
      yield* ticks;
      expect(yield* Fiber.join(audit)).toBe(-1);
      expect(hold.granted).toBe(true);
    }),
  );

  it.effect(
    "a drill's hold on the agent waits for its running evaluation and those that asked first, and later ones wait for the drill",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* tasks(agents);
        const first = yield* evaluation(agents, "eval-1", { memory: 1 * GiB });
        const second = yield* evaluation(agents, "eval-2", { memory: 1 * GiB, pool: "trusted" });
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2"]);

        const drill: { granted: boolean; reasons: Array<string> } = { granted: false, reasons: [] };
        const release = yield* Deferred.make<void>();

        yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              yield* agents.hold("dev-hauke-tasks", 5.5 * GiB, {
                label: "fleet-1 rebuild-drill",
                onWaiting: (r) => Effect.sync(() => void drill.reasons.push(r)),
              });
              drill.granted = true;
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* ticks;

        expect(drill.granted).toBe(false);
        expect(drill.reasons).toEqual([
          "the evaluations on dev-hauke-tasks's host to end: dev-hauke-tasks's running one",
        ]);

        // One that asks now waits for the drill, though it would fit.
        const third = yield* evaluation(agents, "eval-3", { memory: 1 * GiB });
        expect(third.reasons).toEqual([
          "an agent with room to evaluate it; dev-hauke-tasks waits for fleet-1 rebuild-drill on its host",
        ]);

        yield* agents.exited(auth("dev-hauke-tasks"), "eval-1", 0);
        yield* agents.exited(auth("dev-hauke-tasks"), "eval-2", 0);
        yield* ticks;
        expect(drill.granted).toBe(true);
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2"]);
        expect([yield* Fiber.join(first.fiber), yield* Fiber.join(second.fiber)]).toEqual([0, 0]);

        yield* Deferred.succeed(release, undefined);
        yield* ticks;
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2", "eval-3"]);
      }),
  );

  describe("beside a hold, on an agent that says its host's memory", () => {
    const name = "dev-hauke-tasks";

    const live = (
      agents: Agents.Agents["Service"],
      room: HostMemory.Live,
      slots = 4,
      running: ReadonlyArray<string> = [],
    ) =>
      connect(agents, {
        name,
        running,
        platform: "x86_64-linux",
        slots,
        memory: 5 * GiB,
        each: 2.5 * GiB,
        headroom: 8 * GiB,
        reach: 31.5 * GiB,
        evaluates: true,
        pools,
        host: "dev-hauke",
        room,
      });

    const says = (agents: Agents.Agents["Service"], room: HostMemory.Live, slots = 4) =>
      agents.offer(auth(name), slots, room).pipe(Effect.andThen(ticks));

    const exits = (agents: Agents.Agents["Service"], job: string) =>
      agents.exited(auth(name), job, 0).pipe(Effect.andThen(ticks));

    const background = (agents: Agents.Agents["Service"], id = "audit") =>
      Effect.forkChild(
        agents.run({ id, token: id }, "aarch64-linux", {
          evaluation: true,
          background: true,
          pool: "default-branch",
          memory: 1 * GiB,
        }),
      ).pipe(Effect.andThen(ticks));

    it.effect("an evaluation starts while the drill holds its memory, once both fit whole", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* live(agents, { free: 10.7 * GiB, pressure: 0 });
        const drill = yield* holding(agents, 5.5 * GiB);
        expect(drill.hold.granted).toBe(true);

        // Expected to hold 1 GiB, it may take 5.25, which 10.7 GiB don't have beside the drill's 5.5.
        yield* evaluation(agents, "eval", { memory: 1 * GiB });
        expect(started(agent.orders)).toEqual([]);
        yield* says(agents, { free: 10.75 * GiB, pressure: 0 });
        expect(started(agent.orders)).toEqual(["eval"]);
        // A job counts all the evaluation may take too.
        expect(agents.usage()[0]?.room).toBe(0);
      }),
    );

    it.effect("fleet-751: the drill waits while a running evaluation may take what it needs", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* live(agents, { free: 10 * GiB, pressure: 0 });
        yield* evaluation(agents, "eval", { memory: 1 * GiB });
        expect(started(agent.orders)).toEqual(["eval"]);

        // By what the evaluation is expected to hold both fit; by what it may take they don't, and the
        // drill's VMs lock their memory.
        const drill = yield* holding(agents, 5.5 * GiB);
        expect(drill.hold.granted).toBe(false);
        expect(drill.hold.reasons).toEqual([
          "5.5 GiB of dev-hauke-tasks's host, which has 4.8 GiB free beside its work",
        ]);

        // What it holds already is gone from the free memory, and counts once.
        yield* says(agents, { free: 7.75 * GiB, pressure: 0, held: { eval: 3 * GiB } });
        expect(drill.hold.granted).toBe(true);
      }),
    );

    it.effect("a drill counts all the evaluators an evaluation got memory for", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        yield* live(agents, { free: 17 * GiB, pressure: 0 });

        yield* Effect.forkChild(
          agents.run({ id: "eval", token: "eval" }, "aarch64-linux", {
            evaluation: true,
            pool: "pr",
            memory: 1 * GiB,
            evaluators: 4,
          }),
        );
        yield* ticks;
        // Three evaluators may take 15.75 GiB.
        const drill = yield* holding(agents, 5.5 * GiB);
        expect(drill.hold.granted).toBe(false);
        yield* says(agents, { free: 21.25 * GiB, pressure: 0 });
        expect(drill.hold.granted).toBe(true);
      }),
    );

    it.effect("a restarted controller knows what an evaluation got memory for", () =>
      Effect.gen(function* () {
        const before = Agents.make("key", 1);
        const journal: Array<string> = [];
        yield* live(before, { free: 11 * GiB, pressure: 0 });

        yield* Effect.forkChild(
          before.run({ id: "eval", token: "eval" }, "aarch64-linux", {
            evaluation: true,
            pool: "pr",
            memory: 1 * GiB,
            placing: (p) => Effect.sync(() => void journal.push(JSON.stringify(p))),
          }),
        );
        yield* ticks;

        const after = Agents.make("key", 1);
        const placement = JSON.parse(journal[0]!) as Agents.Placement;
        yield* Effect.forkChild(yield* after.adopt("eval", placement));
        yield* live(after, { free: 11 * GiB, pressure: 0 }, 4, ["eval"]);
        const drill = yield* holding(after, 5.5 * GiB);
        expect(drill.hold.granted).toBe(true);
      }),
    );

    it.effect("neither starts beside the other while the host stalls or its reading is old", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* live(agents, { free: 30 * GiB, pressure: HostMemory.pressureLimit });
        const drill = yield* holding(agents, 5.5 * GiB);
        yield* evaluation(agents, "eval");
        expect(started(agent.orders)).toEqual([]);
        yield* says(agents, { free: 30 * GiB, pressure: 0 });
        expect(started(agent.orders)).toEqual(["eval"]);
        yield* drill.release;

        yield* later(HostMemory.freshFor + 1000);
        const second = yield* holding(agents, 5.5 * GiB);
        expect(second.hold.granted).toBe(false);
        yield* says(agents, { free: 30 * GiB, pressure: 0 });
        expect(second.hold.granted).toBe(true);
      }),
    );

    it.effect("evaluations that keep coming don't keep the drill waiting", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* live(agents, { free: 12 * GiB, pressure: 0 });
        yield* evaluation(agents, "eval-1");
        yield* evaluation(agents, "eval-2");
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2"]);
        const drill = yield* holding(agents, 5.5 * GiB);

        // The next fits beside the one left, but not beside the drill's room too.
        yield* evaluation(agents, "eval-3");
        yield* exits(agents, "eval-1");
        expect(drill.hold.granted).toBe(true);
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2"]);
        yield* exits(agents, "eval-2");
        expect(started(agent.orders)).toEqual(["eval-1", "eval-2", "eval-3"]);
      }),
    );

    it.effect("drills that follow each other don't keep an evaluation waiting", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // Room for one of them at a time, or, by the first job's rule, for none.
        const agent = yield* live(agents, { free: 6 * GiB, pressure: 0 });
        const first = yield* holding(agents, 5.5 * GiB);
        yield* evaluation(agents, "eval");
        const second = yield* holding(agents, 5.5 * GiB);
        expect([first.hold.granted, second.hold.granted]).toEqual([true, false]);
        expect(second.hold.reasons).toEqual([
          "5.5 GiB of dev-hauke-tasks's host, which has 0.0 GiB free beside its work and an evaluation that asked first",
        ]);

        yield* first.release;
        expect(started(agent.orders)).toEqual(["eval"]);
        expect(second.hold.granted).toBe(false);
        yield* exits(agents, "eval");
        expect(second.hold.granted).toBe(true);
      }),
    );

    it.effect("an evaluation that asked later doesn't keep the older one a drill waits for", () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        // The host has nothing free, so only the first job or hold starts.
        const agent = yield* live(agents, { free: 0, pressure: 0 }, 1);
        yield* task(agents, "t", 1 * GiB);
        yield* ticks;

        const evaluate = (id: string, project: string) =>
          Effect.forkChild(
            agents.run({ id, token: id }, "aarch64-linux", {
              evaluation: true,
              pool: "pr",
              memory: 1 * GiB,
              rank: { project, expected: 0, run: project === "critical" ? 0 : 1 },
            }),
          ).pipe(Effect.andThen(ticks));

        yield* evaluate("older", "busy");
        const drill = yield* holding(agents, 5.5 * GiB);
        yield* evaluate("later", "critical");
        yield* exits(agents, "t");
        yield* exits(agents, started(agent.orders)[1]!);
        // The older one goes first of the three, then the drill.
        expect(started(agent.orders)).toEqual(["t", "older"]);
        expect(drill.hold.granted).toBe(true);
        yield* drill.release;
        expect(started(agent.orders)).toEqual(["t", "older", "later"]);
      }),
    );

    it.effect(
      "a background evaluation runs beside a drill, and stops for one it leaves no room",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          const agent = yield* live(agents, { free: 11 * GiB, pressure: 0 });
          yield* background(agents);
          const first = yield* holding(agents, 5.5 * GiB);
          expect(first.hold.granted).toBe(true);
          expect(agent.orders.map((o) => `${o._tag} ${o.job}`)).toEqual(["Start audit"]);

          const second = yield* holding(agents, 5.5 * GiB);
          expect(agent.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });
          yield* exits(agents, "audit");
          expect(second.hold.granted).toBe(true);
          yield* background(agents, "again");
          expect(started(agent.orders)).toEqual(["audit"]);
          yield* second.release;
          expect(started(agent.orders)).toEqual(["audit", "again"]);
        }),
    );

    it.effect(
      "an evaluator agent on the same host, whose memory it doesn't count, still waits",
      () =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1);
          yield* live(agents, { free: 40 * GiB, pressure: 0 }, 0);

          const evaluator = yield* connect(agents, {
            name: "dev-hauke",
            platform: "x86_64-linux",
            evaluator: true,
            host: "dev-hauke",
          });

          const drill = yield* holding(agents, 5.5 * GiB);
          expect(drill.hold.granted).toBe(true);
          yield* evaluation(agents, "eval", { pool: "trusted" });
          expect(started(evaluator.orders)).toEqual([]);
          yield* drill.release;
          expect(started(evaluator.orders)).toEqual(["eval"]);
        }),
    );
  });
});

describe("a job's placement, which the journal keeps for the next controller", () => {
  const placement = {
    agent: "mac-a",
    at: 0,
    deploy: false,
    build: false,
    background: false,
    evaluation: false,
    reserves: 0,
  };

  it.effect("is journaled before its agent hears of the job", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const mac = yield* connect(agents);
      const journaled = yield* Deferred.make<void>();
      const placements: Array<Agents.Placement> = [];

      yield* Effect.forkChild(
        agents.run({ id: "a", token: "ta" }, "aarch64-darwin", {
          placing: (p) =>
            Effect.sync(() => void placements.push(p)).pipe(
              Effect.andThen(Deferred.await(journaled)),
            ),
        }),
      );
      yield* ticks;
      expect(placements).toEqual([placement]);
      expect(mac.orders).toEqual([]);

      yield* Deferred.succeed(journaled, undefined);
      yield* ticks;
      expect(mac.orders.map((o) => o._tag)).toEqual(["Start"]);
    }),
  );

  it.effect("says of a host deploy whether its agent's worker writes the host's record", () =>
    Effect.gen(function* () {
      const placed = (records?: boolean) =>
        Effect.gen(function* () {
          const agents = Agents.make("key", 1, [], null, { tower: "tower" });
          const placements: Array<Agents.Placement> = [];

          yield* connect(agents, {
            name: "tower",
            platform: "x86_64-linux",
            deploys: "tower",
            ...(records === undefined ? {} : { records }),
          });

          yield* Effect.forkChild(
            agents.run({ id: "d", token: "td" }, "x86_64-linux", {
              host: "tower",
              placing: (p) => Effect.sync(() => void placements.push(p)),
            }),
          );
          yield* ticks;

          return placements.map((p) => p.records);
        });

      expect(yield* placed()).toEqual([false]);
      expect(yield* placed(true)).toEqual([true]);
    }),
  );

  it.effect("never starts a job the journal didn't take, which gives its slot to the next", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const mac = yield* connect(agents);

      const code = yield* agents.run({ id: "a", token: "ta" }, "aarch64-darwin", {
        placing: () => Effect.die("disk full"),
      });

      expect(code).toBe(-1);

      yield* waitFor(agents, "b", "aarch64-darwin");
      expect(mac.orders.map((o) => o._tag === "Start" && o.job)).toEqual(["b"]);
    }),
  );

  it.effect("never starts a job stopped while it was journaled, whose agent says it ran none", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const mac = yield* connect(agents);
      const journaled = yield* Deferred.make<void>();

      const job = yield* Effect.forkChild(
        agents.run({ id: "a", token: "ta" }, "aarch64-darwin", {
          placing: () => Deferred.await(journaled),
        }),
      );

      yield* ticks;
      yield* agents.stop("a");
      yield* Deferred.succeed(journaled, undefined);
      yield* ticks;
      expect(mac.orders).toEqual([{ _tag: "Stop", job: "a" }]);

      // The agent answers a stop of a worker it doesn't run (Agent.ts `obey`).
      yield* agents.exited(auth(), "a", -1);
      expect(yield* Fiber.join(job)).toBe(-1);
    }),
  );

  it.effect(
    "lets the next controller take over the worker, which its agent reports and isn't stopped",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const exited = yield* Effect.forkChild(yield* agents.adopt("a", placement));

        // Its slot is taken: another job waits.
        const other = yield* waitFor(agents, "b", "aarch64-darwin");
        const mac = yield* connect(agents, { running: ["a"] });
        expect(mac.orders).toEqual([]);
        expect(agents.agentOf("a")).toBe("mac-a");

        yield* agents.exited(auth(), "a", 0);
        expect(yield* Fiber.join(exited)).toBe(0);
        yield* ticks;
        expect(mac.orders.map((o) => o._tag)).toEqual(["Start"]);
        expect(other.fiber.pollUnsafe()).toBeUndefined();
      }),
  );

  it.effect("counts a worker lost whose agent comes back without it", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const exited = yield* Effect.forkChild(yield* agents.adopt("a", placement));
      yield* connect(agents, { running: [] });
      expect(yield* Fiber.join(exited)).toBe(-1);
    }),
  );

  it.effect(
    "counts a worker lost whose agent stays away as long as a connected one may, a deploy's for longer",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const task = yield* Effect.forkChild(yield* agents.adopt("a", placement));

        const deploy = yield* Effect.forkChild(
          yield* agents.adopt("d", { ...placement, deploy: true }),
        );

        yield* later("4 minutes");
        expect(task.pollUnsafe()).toBeUndefined();
        yield* later("1 minute");
        expect(yield* Fiber.join(task)).toBe(-1);
        expect(deploy.pollUnsafe()).toBeUndefined();
        yield* later("25 minutes");
        expect(yield* Fiber.join(deploy)).toBe(-1);
      }),
  );
});

describe("an agent's slots", () => {
  /** Jobs of `dir` (`<pool>/<project>`) that wait for an x86_64-linux agent, and the slot each got where. */
  const slotted = (agents: Agents.Agents["Service"], dir: string, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const got = new Map<string, { readonly agent: string; readonly workspace: string | null }>();

      for (const id of ids)
        yield* Effect.forkChild(
          agents.run({ id, token: `t${id}` }, "x86_64-linux", {
            pool: "pr",
            workspaces: dir,
            assigned: (a) => void got.set(id, { agent: a.name, workspace: a.workspace }),
          }),
        );

      yield* ticks;

      return got;
    });

  const on = (
    got: ReadonlyMap<string, { readonly agent: string; readonly workspace: string | null }>,
    agent: string,
  ) =>
    [...got.values()]
      .filter((g) => g.agent === agent)
      .map((g) => g.workspace)
      .toSorted();

  it.effect(
    "are numbered by each agent from its lowest free one, so none passes the agent's own slots",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const pr = ["pr"] as const;
        yield* connect(agents, {
          name: "dev-hauke",
          platform: "x86_64-linux",
          slots: 4,
          pools: pr,
        });
        yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 3, pools: pr });

        // A burst of eight: seven run, the eighth waits.
        const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
        const got = yield* slotted(agents, "pr/t3code", ids);

        expect(got.size).toBe(7);
        expect(on(got, "dev-hauke")).toEqual([0, 1, 2, 3].map((i) => `pr/t3code/slot-${i}`));
        expect(on(got, "tower")).toEqual([0, 1, 2].map((i) => `pr/t3code/slot-${i}`));

        // The waiting job takes the slot a finished one left, as soon as its agent says so.
        const [done, { workspace }] = [...got].find(
          ([, g]) => g.agent === "tower" && g.workspace === "pr/t3code/slot-1",
        )!;

        yield* agents.exited(auth("tower"), done, 0);
        yield* ticks;
        expect(got.get("h")).toEqual({ agent: "tower", workspace });
      }),
  );

  it.effect("are numbered per pool and project", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 3, pools: ["pr"] });

      const t3code = yield* slotted(agents, "pr/t3code", ["a"]);
      const studienbuch = yield* slotted(agents, "pr/studienbuch", ["b", "c"]);

      expect(on(t3code, "tower")).toEqual(["pr/t3code/slot-0"]);
      expect(on(studienbuch, "tower")).toEqual(["pr/studienbuch/slot-0", "pr/studienbuch/slot-1"]);
    }),
  );

  it.effect("stay held by a worker a restarted controller took over", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);

      yield* agents
        .adopt("earlier", {
          agent: "tower",
          at: 0,
          deploy: false,
          build: false,
          background: false,
          evaluation: false,
          reserves: 0,
          workspace: "pr/t3code/slot-0",
        })
        .pipe(Effect.flatten, Effect.forkChild);

      yield* connect(agents, {
        name: "tower",
        platform: "x86_64-linux",
        slots: 3,
        pools: ["pr"],
        running: ["earlier"],
      });

      const got = yield* slotted(agents, "pr/t3code", ["a"]);

      expect(on(got, "tower")).toEqual(["pr/t3code/slot-1"]);
    }),
  );

  it.effect("go to no job without a workspace, such as a build", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "tower", platform: "x86_64-linux", slots: 3, pools: ["pr"] });
      let workspace: string | null | undefined;

      yield* Effect.forkChild(
        agents.run({ id: "a", token: "ta" }, "x86_64-linux", {
          pool: "pr",
          assigned: (a) => void (workspace = a.workspace),
        }),
      );
      yield* ticks;

      expect(workspace).toBeNull();
    }),
  );
});

describe("an agent on another build of Calder than the controller's", () => {
  const GiB = 1024 ** 3;
  const linux = { platform: "x86_64-linux", slots: 3 };

  const job = (
    agents: Agents.Agents["Service"],
    id: string,
    options: Parameters<typeof agents.run>[2] = {},
  ) =>
    Effect.forkChild(agents.run({ id, token: id }, "x86_64-linux", options)).pipe(
      Effect.tap(() => ticks),
    );

  const started = (agent: { readonly orders: ReadonlyArray<AgentOrder> }) =>
    agent.orders.flatMap((o) => (o._tag === "Start" ? [o.job] : []));

  const ends = (agents: Agents.Agents["Service"], agent: string, id: string) =>
    agents.exited(auth(agent), id, 0).pipe(Effect.andThen(ticks));

  it.effect("takes no new job and goes on once it switched, the busiest first, one at a time", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const other = yield* connect(agents, { name: "other", ...linux });
      const busy = yield* connect(agents, { name: "busy", ...linux });
      yield* job(agents, "z");
      yield* job(agents, "a", { prefer: ["busy"] });
      yield* job(agents, "b", { prefer: ["busy"] });
      yield* agents.turnOver("b2");
      expect(agents.usage().map((a) => [a.name, a.free, a.switching])).toEqual([
        ["other", 2, false],
        ["busy", 0, true],
      ]);
      yield* job(agents, "c");
      expect(started(busy)).toEqual(["a", "b"]);
      expect(started(other)).toEqual(["z", "c"]);

      // Its jobs end, and it restarts onto the controller's build.
      yield* ends(agents, "busy", "a");
      yield* ends(agents, "busy", "b");
      yield* Fiber.interrupt(busy.fiber);
      const switched = yield* connect(agents, { name: "busy", build: "b2", ...linux });
      yield* job(agents, "d");
      yield* agents.turnOver("b2");
      yield* job(agents, "e");
      expect(started(other)).toEqual(["z", "c", "d"]);
      expect(started(switched)).toEqual(["e"]);
      expect(agents.usage().map((a) => a.switching)).toEqual([true, false]);
    }),
  );

  it.effect(
    "still counts as the one with room for a large job, which waits for it and says why",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const large = yield* connect(agents, { name: "large", ...linux, memory: 10 * GiB });
        yield* job(agents, "a", { memory: GiB });
        const small = yield* connect(agents, { name: "small", ...linux, memory: 4 * GiB });
        yield* agents.turnOver("b2");
        const reasons: Array<string> = [];

        yield* job(agents, "big", {
          memory: 6 * GiB,
          rank: { project: "app", expected: 0, run: 0, main: true },
          onWaiting: (reason) => Effect.sync(() => void reasons.push(reason)),
        });

        expect(started(small)).toEqual([]);
        expect(reasons).toEqual([
          "a slot of large with room for its 6.0 GiB; large takes no new jobs until it runs the controller's Calder",
        ]);
        // It keeps no room, which its running jobs have to leave first.
        expect((yield* agents.reservations).map((r) => r.drain)).toEqual([null, null]);

        yield* ends(agents, "large", "a");
        yield* Fiber.interrupt(large.fiber);

        const switched = yield* connect(agents, {
          name: "large",
          build: "b2",
          ...linux,
          memory: 10 * GiB,
        });

        expect(started(switched)).toEqual(["big"]);
      }),
  );

  it.effect("takes jobs again after an hour, and is asked again two hours later", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { name: "busy", ...linux });
      yield* job(agents, "long");
      yield* agents.turnOver("b2");
      yield* job(agents, "next");
      yield* later("59 minutes");
      yield* agents.turnOver("b2");
      expect(started(agent)).toEqual(["long"]);
      yield* later("2 minutes");
      yield* agents.turnOver("b2");
      yield* ticks;
      expect(started(agent)).toEqual(["long", "next"]);
      yield* later("119 minutes");
      yield* agents.turnOver("b2");
      expect(agents.usage()[0]?.switching).toBe(false);
      yield* later("2 minutes");
      yield* agents.turnOver("b2");
      expect(agents.usage()[0]?.switching).toBe(true);
    }),
  );

  it.effect("gives its turn to the next once it stayed away", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const gone = yield* connect(agents, { name: "gone", ...linux });
      yield* job(agents, "a");
      yield* connect(agents, { name: "next", ...linux });
      yield* agents.turnOver("b2");
      yield* Fiber.interrupt(gone.fiber);
      yield* later("6 minutes");
      yield* agents.turnOver("b2");
      expect(agents.usage().map((a) => [a.name, a.switching])).toEqual([
        ["gone", false],
        ["next", true],
      ]);
    }),
  );

  it.effect("has a run's evaluation wait for it, and stops a background one", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      const agent = yield* connect(agents, { name: "only", evaluates: true, ...linux });
      yield* job(agents, "audit", { evaluation: true, background: true });
      yield* agents.turnOver("b2");
      yield* ticks;
      expect(agent.orders.at(-1)).toEqual({ _tag: "Stop", job: "audit" });
      yield* agents.exited(auth("only"), "audit", 143);

      const evaluation = yield* job(agents, "evaluation", {
        evaluation: true,
        within: "2 minutes",
      });

      yield* later("5 minutes");
      expect(evaluation.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(agent.fiber);

      const switched = yield* connect(agents, {
        name: "only",
        build: "b2",
        evaluates: true,
        ...linux,
      });

      expect(started(switched)).toEqual(["evaluation"]);
    }),
  );

  it.effect(
    "takes jobs again when it doesn't switch though it runs none, such as one that can't",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1);
        const agent = yield* connect(agents, { name: "stuck", ...linux });
        yield* agents.turnOver("b2");
        yield* job(agents, "a");
        yield* later("9 minutes");
        yield* agents.turnOver("b2");
        expect(started(agent)).toEqual([]);
        yield* later("2 minutes");
        yield* agents.turnOver("b2");
        yield* ticks;
        expect(started(agent)).toEqual(["a"]);
      }),
  );

  it.effect(
    "goes on finishing its jobs when it only reconnects, and still takes its host's deploy",
    () =>
      Effect.gen(function* () {
        const agents = Agents.make("key", 1, [], null, { tower: "tower" });
        const first = yield* connect(agents, { name: "tower", deploys: "tower", ...linux });
        yield* job(agents, "a");
        yield* agents.turnOver("b2");
        yield* Fiber.interrupt(first.fiber);

        const again = yield* connect(agents, {
          name: "tower",
          deploys: "tower",
          running: ["a"],
          ...linux,
        });

        yield* job(agents, "b");
        yield* job(agents, "deploy", { host: "tower" });
        expect(started(again)).toEqual(["deploy"]);
      }),
  );

  it.effect("isn't waited for by a build that prefers it", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "busy", ...linux, builds: 1 });
      yield* job(agents, "a");
      const other = yield* connect(agents, { name: "other", ...linux, builds: 1 });
      yield* agents.turnOver("b2");
      yield* job(agents, "build", {
        build: `/nix/store/${"a".repeat(32)}-build.drv`,
        prefer: ["busy"],
      });
      expect(started(other)).toEqual(["build"]);
    }),
  );

  it.effect("isn't one that runs the same build, or that takes no jobs", () =>
    Effect.gen(function* () {
      const agents = Agents.make("key", 1);
      yield* connect(agents, { name: "same", build: "b2", ...linux });
      yield* connect(agents, { name: "deploys", platform: "x86_64-linux", slots: 0 });
      yield* connect(agents, { name: "older", compatibility: 0, ...linux });
      yield* agents.turnOver("b2");
      expect(agents.usage().map((a) => a.switching)).toEqual([false, false, false]);
      yield* connect(agents, { name: "builds", platform: "x86_64-linux", slots: 0, builds: 1 });
      yield* agents.turnOver("b2");
      expect(agents.usage().map((a) => a.switching)).toEqual([false, false, false, true]);
    }),
  );
});
