import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { sized, toBuild } from "#/controller/Runs.ts";
import * as Slots from "#/controller/Slots.ts";
import type * as HostMemory from "#/HostMemory.ts";

const minutes = (n: number) => n * 60_000;

/** Jobs that record when they start and run until `hold` completes. */
const harness = (slots: Slots.Slots) =>
  Effect.gen(function* () {
    const order: Array<string> = [];
    const hold = yield* Deferred.make<void>();

    const job = (name: string, claim: Slots.Claim) =>
      Effect.forkChild(
        slots.with(
          claim,
          Effect.sync(() => order.push(name)).pipe(Effect.andThen(Deferred.await(hold))),
        ),
      );

    return { order, hold, job };
  });

describe("Slots", () => {
  it.effect("hands a freed slot to the shortest waiting step, within the project limit", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 2, perProject: 1 });
      const { order, hold, job } = yield* harness(slots);
      const a = yield* job("shard-1", { project: "t3code", expected: minutes(10), run: 0 });
      const b = yield* job("qa", { project: "studienbuch", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      const long = yield* job("shard-2", { project: "t3code", expected: minutes(10), run: 0 });
      const short = yield* job("smoke", { project: "t3code", expected: minutes(2), run: 0 });
      yield* Effect.yieldNow;
      expect(order).toEqual(["shard-1", "qa"]);
      expect(slots.usage()).toEqual({ running: 2, waiting: 2, capacity: 2 });

      yield* Deferred.succeed(hold, undefined);
      yield* Effect.forEach([a, b, short, long], Fiber.join);
      expect(order).toEqual(["shard-1", "qa", "smoke", "shard-2"]);
    }),
  );

  it.effect("lets a project use slots nobody else waits for", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 3, perProject: 2 });
      const { order, hold, job } = yield* harness(slots);

      for (const i of [1, 2, 3])
        yield* job(`t3code-${i}`, { project: "t3code", expected: minutes(10), run: 0 });
      yield* job("t3code-4", { project: "t3code", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      expect(order).toEqual(["t3code-1", "t3code-2", "t3code-3"]);
      yield* job("hopwatch", { project: "hopwatch", expected: minutes(5), run: 0 });
      yield* Effect.yieldNow;
      expect(slots.usage()).toEqual({ running: 3, waiting: 2, capacity: 3 });
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      // A freed slot goes to the project under its share, although t3code's step is shorter.
      expect(order.slice(3)).toEqual(["hopwatch", "t3code-4"]);
    }),
  );

  it.effect(
    "keeps one project's stuck plans from holding every slot, even while nobody else waits",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 4, maxPerProject: 1 });
        const { order, hold, job } = yield* harness(slots);

        for (const pr of [2, 3, 4])
          yield* job(`infra-pr-${pr}`, {
            project: "infra",
            expected: 0,
            run: pr,
            label: `infra-${pr}'s plan`,
          });
        yield* Effect.yieldNow;
        expect(order).toEqual(["infra-pr-2"]);
        expect(slots.waitsFor({ project: "infra", expected: 0, run: 7 })).toContain(
          "infra-2's plan",
        );
        // The default branch's push came last, but goes before the pull requests' plans that wait.
        yield* job("infra-main", { project: "infra", expected: 0, run: 6, critical: true });
        yield* job("t3code", { project: "t3code", expected: 0, run: 6 });
        yield* Effect.yieldNow;
        expect(order).toEqual(["infra-pr-2", "t3code"]);
        expect(slots.waitsFor({ project: "hopwatch", expected: 0, run: 7 })).toBeNull();
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order.slice(2)).toEqual(["infra-main", "infra-pr-3", "infra-pr-4"]);
      }),
  );

  it.effect(
    "gives a step that follows a default-branch deploy an hour's head start, after critical work",
    () =>
      Effect.gen(function* () {
        let at = 0;
        const slots = Slots.make({ capacity: 1, now: () => at });
        const { order, hold, job } = yield* harness(slots);
        yield* job("busy", { project: "t3code", expected: 0, run: 0 });
        yield* Effect.yieldNow;
        // t3code-1973's mobile-update, which TestFlight waits for, behind newer runs' tests on 3 Dec.
        yield* job("mobile-update", {
          project: "t3code",
          expected: minutes(10),
          run: 10,
          follows: true,
        });
        yield* job("pr-test", { project: "t3code", expected: minutes(1), run: 30 });
        yield* job("deploy", { project: "infra", expected: minutes(5), run: 40, critical: true });
        yield* Effect.yieldNow;
        // A step that would score first otherwise still waits for both.
        expect(slots.waitsFor({ project: "studienbuch", expected: 0, run: 50 })).toContain(
          "2 ahead",
        );
        // A pull request's step that waited more than an hour longer goes first, though.
        at = minutes(70);
        yield* job("tidy", { project: "t3code", expected: minutes(1), run: 60, follows: true });
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["busy", "deploy", "mobile-update", "pr-test", "tidy"]);
      }),
  );

  it.effect(
    "gives a step of the run a merge queue waits for the next slot, but not before all",
    () =>
      Effect.gen(function* () {
        let at = 0;
        const slots = Slots.make({ capacity: 1, now: () => at });
        const { order, hold, job } = yield* harness(slots);
        yield* job("busy", { project: "calder", expected: 0, run: 0 });
        yield* Effect.yieldNow;
        yield* job("overdue", { project: "igs", expected: minutes(1), run: 1 });
        yield* Effect.yieldNow;
        at = minutes(40);
        yield* job("test-sync", { project: "studienbuch", expected: minutes(1), run: 5 });
        yield* job("lint", { project: "t3code", expected: minutes(1), run: 6 });
        yield* Effect.yieldNow;
        // 24 Dec: studienbuch's train had one step left, whose retry took 32 s after 28 minutes in this queue.
        at = minutes(68);
        yield* job("train test-server", {
          project: "studienbuch",
          expected: 0,
          run: 9,
          head: () => true,
        });
        yield* job("deploy", { project: "infra", expected: minutes(5), run: 10, critical: true });
        yield* Effect.yieldNow;
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        // Work that waited over an hour longer keeps its turn.
        expect(order).toEqual([
          "busy",
          "deploy",
          "overdue",
          "train test-server",
          "test-sync",
          "lint",
        ]);
      }),
  );

  it.effect("puts a claim first once the merge queue waits for its run, also while it waits", () =>
    Effect.gen(function* () {
      let at = 0;
      let head = false;
      const slots = Slots.make({ capacity: 1, now: () => at });
      const { order, hold, job } = yield* harness(slots);
      yield* job("busy", { project: "app", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      yield* job("older", { project: "app", expected: 0, run: 1 });
      yield* Effect.yieldNow;
      at = minutes(30);
      yield* job("merge", { project: "app", expected: 0, run: 2, head: () => head });
      yield* Effect.yieldNow;
      head = true;
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      expect(order).toEqual(["busy", "merge", "older"]);
    }),
  );

  it.effect("counts a retry's wait from when its step first asked", () =>
    Effect.gen(function* () {
      let at = 0;
      const slots = Slots.make({ capacity: 1, now: () => at });
      const { order, hold, job } = yield* harness(slots);
      yield* job("busy", { project: "calder", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      at = minutes(20);
      yield* job("newer", { project: "calder", expected: minutes(1), run: 2 });
      yield* Effect.yieldNow;
      at = minutes(30);
      yield* job("retry", { project: "calder", expected: minutes(1), run: 1, since: minutes(5) });
      yield* Effect.yieldNow;
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      expect(order).toEqual(["busy", "retry", "newer"]);
    }),
  );

  it.effect(
    "runs a newer run's short step of a project before an older run's long one, and the older run first when they score the same",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1, now: () => 0 });
        const { order, hold, job } = yield* harness(slots);
        yield* job("busy", { project: "infra", expected: 0, run: 0 });
        yield* Effect.yieldNow;
        // A whole-fleet rebuild's m1 of an older run, and a one-file pull request's m1 of a newer one.
        yield* job("fleet-m1", { project: "infra", expected: minutes(100), run: 10 });
        yield* job("one-file-m1", { project: "infra", expected: minutes(6), run: 20 });
        yield* job("new-lint", { project: "infra", expected: minutes(1), run: 20 });
        yield* job("old-lint", { project: "infra", expected: minutes(1), run: 10 });
        yield* Effect.yieldNow;
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["busy", "old-lint", "new-lint", "one-file-m1", "fleet-m1"]);
      }),
  );

  it.effect("counts as ahead only the waiters that go first", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1, now: () => 0 });
      const { hold, job } = yield* harness(slots);
      yield* job("busy", { project: "infra", expected: 0, run: 0, label: "infra-1 busy" });
      yield* job("fleet-m1", { project: "infra", expected: minutes(100), run: 10 });
      yield* Effect.yieldNow;
      expect(slots.waitsFor({ project: "infra", expected: minutes(6), run: 20 })).toBe(
        "1 of 1 busy: infra-1 busy",
      );
      expect(slots.waitsFor({ project: "infra", expected: minutes(200), run: 20 })).toBe(
        "1 of 1 busy: infra-1 busy; 1 ahead",
      );
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect(
    "ages a project's long step forward past a newer run's short one once it waited long enough",
    () =>
      Effect.gen(function* () {
        let clock = 0;
        const slots = Slots.make({ capacity: 1, now: () => clock });
        const { order, hold, job } = yield* harness(slots);
        yield* job("busy", { project: "infra", expected: 0, run: 0 });
        yield* Effect.yieldNow;
        yield* job("fleet-m1", { project: "infra", expected: minutes(100), run: 10 });
        yield* Effect.yieldNow;
        clock = minutes(95);
        yield* job("one-file-m1", { project: "infra", expected: minutes(6), run: 20 });
        yield* Effect.yieldNow;
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["busy", "fleet-m1", "one-file-m1"]);
      }),
  );

  it.effect("ages waiting steps, so a long one waiting long enough beats a fresh short one", () =>
    Effect.gen(function* () {
      let clock = 0;
      const slots = Slots.make({ capacity: 1, now: () => clock });
      const { order, hold, job } = yield* harness(slots);
      yield* job("busy", { project: "calder", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      yield* job("typecheck", { project: "t3code", expected: minutes(10), run: 0 });
      yield* Effect.yieldNow;
      clock = minutes(12);
      yield* job("hopwatch", { project: "hopwatch", expected: minutes(1), run: clock });
      yield* Effect.yieldNow;
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      expect(order).toEqual(["busy", "typecheck", "hopwatch"]);
    }),
  );

  it.effect("counts reserved jobs at once, even past capacity, until they are given back", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 2, perProject: 1 });
      const { order, hold, job } = yield* harness(slots);
      const giveBack = [slots.reserve("t3code"), slots.reserve("t3code"), slots.reserve("t3code")];
      expect(slots.usage()).toEqual({ running: 3, waiting: 0, capacity: 2 });
      yield* job("new", { project: "calder", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      expect(order).toEqual([]);
      yield* giveBack[0]!;
      yield* giveBack[1]!;
      yield* Effect.yieldNow;
      expect(order).toEqual(["new"]);
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect(
    "lets other claims take the slot of one that waits for memory elsewhere, and gives it back past capacity",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1 });
        const { order, hold, job } = yield* harness(slots);
        const room = yield* Deferred.make<void>();
        const drillClaim = { project: "fleet", expected: minutes(5), run: 0 };

        const drill = yield* Effect.forkChild(
          slots.with(
            drillClaim,
            slots
              .aside(drillClaim, (park) => Effect.andThen(park, Deferred.await(room)))
              .pipe(
                Effect.andThen(Effect.sync(() => order.push("drill"))),
                Effect.andThen(Deferred.await(hold)),
              ),
          ),
        );

        yield* Effect.yieldNow;
        const plain = yield* job("plain", { project: "fleet", expected: minutes(5), run: 1 });
        yield* Effect.yieldNow;
        expect(order).toEqual(["plain"]);

        // The drill's room came: it runs beside the plain build, and the next claim waits for both.
        yield* Deferred.succeed(room, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["plain", "drill"]);
        yield* job("next", { project: "fleet", expected: minutes(5), run: 2 });
        yield* Effect.yieldNow;
        expect(slots.usage()).toEqual({ running: 2, waiting: 1, capacity: 1 });

        yield* Deferred.succeed(hold, undefined);
        yield* Effect.forEach([drill, plain], Fiber.join);
        yield* Effect.yieldNow;
        expect(order).toEqual(["plain", "drill", "next"]);
      }),
  );

  it.effect("keeps the slot of a claim whose wait ends before it has to park", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1 });
      const { order, hold, job } = yield* harness(slots);
      const drillClaim = { project: "fleet", expected: minutes(5), run: 0 };

      yield* Effect.forkChild(
        slots.with(
          drillClaim,
          slots.aside(drillClaim, () => Effect.void).pipe(Effect.andThen(Deferred.await(hold))),
        ),
      );

      yield* Effect.yieldNow;
      yield* job("plain", { project: "fleet", expected: minutes(5), run: 1 });
      yield* Effect.yieldNow;
      expect(order).toEqual([]);
      expect(slots.usage()).toEqual({ running: 1, waiting: 1, capacity: 1 });
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect("parks nothing once the wait ended, however late `park` comes", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1 });
      const { order, hold, job } = yield* harness(slots);
      const drillClaim = { project: "fleet", expected: minutes(5), run: 0 };
      let late = Effect.void;

      yield* Effect.forkChild(
        slots.with(
          drillClaim,
          slots
            .aside(drillClaim, (park) => Effect.sync(() => void (late = park)))
            .pipe(Effect.andThen(Deferred.await(hold))),
        ),
      );

      yield* Effect.yieldNow;
      yield* late;
      yield* job("plain", { project: "fleet", expected: minutes(5), run: 1 });
      yield* Effect.yieldNow;
      expect(order).toEqual([]);
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect("leaves the lane to critical work while claims back from aside run past capacity", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1, lane: 1 });
      const { order, hold, job } = yield* harness(slots);
      const room = yield* Deferred.make<void>();
      const drillClaim = { project: "fleet", expected: minutes(5), run: 0 };

      yield* Effect.forkChild(
        slots.with(
          drillClaim,
          slots
            .aside(drillClaim, (park) => Effect.andThen(park, Deferred.await(room)))
            .pipe(Effect.andThen(Deferred.await(hold))),
        ),
      );

      yield* Effect.yieldNow;
      yield* job("plain", { project: "fleet", expected: minutes(5), run: 1 });
      yield* Effect.yieldNow;
      yield* Deferred.succeed(room, undefined);
      yield* Effect.yieldNow;
      yield* job("preview", { project: "fleet", expected: minutes(1), run: 2, critical: true });
      yield* job("deploy", { project: "fleet", expected: minutes(1), run: 3, critical: true });
      yield* Effect.yieldNow;
      // The lane has one slot, which the preview took.
      expect(order).toEqual(["plain", "preview"]);
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect("starts background work that waited only for claims withdrawn or given up", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 3, maxPerProject: 1 });
      const { order, hold, job } = yield* harness(slots);
      yield* job("infra-1 plan", { project: "infra", expected: 0, run: 1 });
      yield* Effect.yieldNow;
      // infra's next plans wait for the project's one plan slot; a check waits behind them.
      yield* job("infra-2 plan", { project: "infra", expected: 0, run: 2, owner: "infra-2" });
      const given = yield* job("infra-3 plan", { project: "infra", expected: 0, run: 3 });
      yield* job("check", { project: "t3code", expected: 0, run: 4, background: true });
      yield* Effect.yieldNow;
      expect(order).toEqual(["infra-1 plan"]);
      slots.withdraw("infra-2");
      yield* Fiber.interrupt(given);
      yield* Effect.yieldNow;
      expect(order).toEqual(["infra-1 plan", "check"]);
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect(
    "gives no slot to a claim an agent elsewhere may take, which holds no other work back",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 4 });
        const { order, hold, job } = yield* harness(slots);
        let elsewhere = true;

        const spill = {
          to: ["aarch64-linux", "x86_64-linux"],
          pool: "pr" as const,
          signal: yield* Deferred.make<void>(),
          elsewhere: () => elsewhere,
        };

        yield* job("test", { project: "t3code", expected: 0, run: 0, spill });
        yield* Effect.yieldNow;
        expect(order).toEqual([]);
        expect(slots.waitsFor({ project: "t3code", expected: 0, run: 0, spill })).toBe(
          "none for it while an agent of x86_64-linux may take it, once it has a free slot",
        );
        const alone = { ...spill, to: ["aarch64-linux"] };
        expect(slots.waitsFor({ project: "t3code", expected: 0, run: 0, spill: alone })).toContain(
          "an agent of aarch64-linux may",
        );
        // Background work starts beside it, and a later claim sees nothing ahead of it.
        yield* job("check", { project: "t3code", expected: 0, run: 1, background: true });
        yield* Effect.yieldNow;
        expect(order).toEqual(["check"]);
        // Critical work that waits for no agent takes its slot, and a long critical task waits like the others.
        yield* job("e2e", { project: "t3code", expected: 0, run: 3, critical: true, spill });
        const now = { ...spill, elsewhere: () => false };
        yield* job("smoke", { project: "t3code", expected: 0, run: 2, critical: true, spill: now });
        yield* Effect.yieldNow;
        expect(order).toEqual(["check", "smoke"]);
        // Once no agent elsewhere may take it, it takes a free slot.
        elsewhere = false;
        slots.poke();
        yield* Effect.yieldNow;
        expect(order).toEqual(["check", "smoke", "e2e", "test"]);
        yield* Deferred.succeed(hold, undefined);
      }),
  );

  it.effect("gives background work only slots nothing else wants, keeping one free", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 3 });
      const { order, hold, job } = yield* harness(slots);

      for (const n of [1, 2, 3])
        yield* job(`check-${n}`, { project: "t3code", expected: 0, run: 0, background: true });
      yield* Effect.yieldNow;
      // The third would take the last free slot.
      expect(order).toEqual(["check-1", "check-2"]);
      yield* job("push", { project: "hopwatch", expected: minutes(1), run: 1 });
      yield* Effect.yieldNow;
      expect(order).toEqual(["check-1", "check-2", "push"]);
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      expect(order).toEqual(["check-1", "check-2", "push", "check-3"]);
    }),
  );

  it.effect(
    "queues background work like other work once that work waits for it, also when it waited before it queued",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1 });
        const { order, hold, job } = yield* harness(slots);
        const raised = yield* Deferred.make<void>();
        yield* job("check install", {
          project: "studienbuch",
          expected: 0,
          run: 0,
          background: true,
          raised,
        });
        yield* Effect.yieldNow;
        // One slot leaves none free for background work.
        expect(order).toEqual([]);
        expect(
          slots.waitsFor({ project: "studienbuch", expected: 0, run: 0, background: true }),
        ).toBe("0 of 1 busy; 1 ahead; background work starts only while another slot stays free");
        // A pull request's install waits for this one.
        yield* Deferred.succeed(raised, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["check install"]);
        yield* Deferred.succeed(hold, undefined);

        const before = Slots.make({ capacity: 1 });
        const second = yield* harness(before);
        yield* second.job("check lint", {
          project: "studienbuch",
          expected: 0,
          run: 0,
          background: true,
          raised,
        });
        yield* Effect.yieldNow;
        expect(second.order).toEqual(["check lint"]);
        yield* Deferred.succeed(second.hold, undefined);
      }),
  );

  it.effect(
    "counts a raised background claim's wait from its raise, so it doesn't pass work that queued before",
    () =>
      Effect.gen(function* () {
        let clock = 0;
        const slots = Slots.make({ capacity: 1, now: () => clock });
        const { order, hold, job } = yield* harness(slots);
        const raised = yield* Deferred.make<void>();
        yield* job("busy", { project: "infra", expected: 0, run: 0 });
        yield* Effect.yieldNow;
        yield* job("check test", {
          project: "studienbuch",
          expected: minutes(5),
          run: 1,
          background: true,
          raised,
        });
        yield* Effect.yieldNow;
        clock = minutes(170);
        yield* job("pr test", { project: "t3code", expected: minutes(5), run: 2 });
        yield* Effect.yieldNow;
        clock = minutes(180);
        yield* Deferred.succeed(raised, undefined);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order).toEqual(["busy", "pr test", "check test"]);
      }),
  );

  it.effect("gives up the place in the queue when interrupted while waiting", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1 });
      const { order, hold, job } = yield* harness(slots);
      yield* job("busy", { project: "a", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      const waiting = yield* job("cancelled", { project: "a", expected: 0, run: 0 });
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiting);
      expect(slots.usage()).toEqual({ running: 1, waiting: 0, capacity: 1 });
      yield* Deferred.succeed(hold, undefined);
      yield* Effect.yieldNow;
      expect(order).toEqual(["busy"]);
      expect(slots.usage().running).toBe(0);
    }),
  );

  it.effect(
    "starts a deploy's critical step in the lane while long checks hold every slot, and says why others wait",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 2, perProject: 1, lane: 1 });
        const { order, hold, job } = yield* harness(slots);
        yield* job("test-server", {
          project: "t3code",
          expected: minutes(20),
          run: 0,
          label: "t3code-452 test-server",
        });
        yield* job("lint", {
          project: "studienbuch",
          expected: minutes(1),
          run: 0,
          label: "studienbuch-21 lint",
        });
        yield* Effect.yieldNow;
        const check = { project: "studienbuch", expected: minutes(1), run: 0 };
        // Reasons reach pull requests' comments, so another project's steps go unnamed.
        expect(slots.waitsFor(check)).toBe("2 of 2 busy: studienbuch-21 lint, 1 of other projects");
        yield* job("test-web", check);
        yield* job("deploy-pr", {
          project: "studienbuch",
          expected: minutes(1),
          run: 0,
          critical: true,
          label: "studienbuch-21 preview",
        });
        yield* Effect.yieldNow;
        expect(order).toEqual(["test-server", "lint", "deploy-pr"]);
        // The deploy in the lane doesn't make the capacity look exceeded to a check.
        expect(slots.waitsFor(check)).toBe(
          "2 of 2 busy (+1 deploy or preview): studienbuch-21 lint, studienbuch-21 preview, 1 of other projects",
        );
        // The lane is full now, so the next critical step waits, ahead of the check.
        expect(slots.waitsFor({ ...check, critical: true })).toBe(
          "3 of 2 (+1 for deploys) busy: studienbuch-21 lint, studienbuch-21 preview, 1 of other projects",
        );
        yield* job("ready-pr", {
          project: "studienbuch",
          expected: minutes(1),
          run: 0,
          critical: true,
        });
        yield* Effect.yieldNow;
        yield* Deferred.succeed(hold, undefined);
        yield* Effect.yieldNow;
        expect(order.slice(3)).toEqual(["ready-pr", "test-web"]);
      }),
  );

  it.effect("tells a waiting step why, again whenever the queue moves", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1, refresh: "15 seconds" });
      const lint = yield* Deferred.make<void>();
      const rest = yield* Deferred.make<void>();
      const reasons: Array<string> = [];

      const step = (
        label: string,
        until: Deferred.Deferred<void>,
        onWaiting?: (reason: string) => Effect.Effect<void>,
      ) =>
        Effect.forkChild(
          slots.with(
            { project: "t3code", expected: minutes(1), run: 0, label },
            Deferred.await(until),
            onWaiting,
          ),
        );

      yield* step("t3code-1 lint", lint);
      yield* Effect.yieldNow;
      yield* step("t3code-1 test", rest);
      yield* Effect.yieldNow;
      yield* step("t3code-1 build", rest, (reason) => Effect.sync(() => reasons.push(reason)));
      yield* Effect.yieldNow;
      expect(reasons).toEqual(["1 of 1 busy: t3code-1 lint; 1 ahead"]);
      // test takes lint's slot; build no longer counts it, nor itself, as ahead.
      yield* Deferred.succeed(lint, undefined);
      yield* TestClock.adjust("15 seconds");
      expect(reasons).toEqual([
        "1 of 1 busy: t3code-1 lint; 1 ahead",
        "1 of 1 busy: t3code-1 test",
      ]);
      yield* TestClock.adjust("15 seconds");
      expect(reasons).toHaveLength(2);
    }),
  );

  it.effect("keeps a project at its share while another project's step fits, critical or not", () =>
    Effect.gen(function* () {
      // Production sizes: three task slots, two per project, one more for deploys.
      const slots = Slots.make({ capacity: 3, perProject: 2, lane: 1 });
      const { order, hold, job } = yield* harness(slots);

      const deploy = (host: string) => ({
        project: "infra",
        expected: minutes(1),
        run: 0,
        critical: true,
        label: `infra deploy-${host}`,
      });

      yield* job("infra-1", deploy("srv-1"));
      yield* job("infra-2", deploy("srv-2"));
      yield* job("t3code-1", { project: "t3code", expected: minutes(20), run: 0 });
      yield* Effect.yieldNow;
      yield* job("infra-3", deploy("tower"));
      yield* job("t3code-2", { project: "t3code", expected: minutes(5), run: 0 });
      yield* Effect.yieldNow;
      // The lane takes infra's third deploy only because t3code's next step doesn't fit the capacity, which the lane is beyond.
      expect(order).toEqual(["infra-1", "infra-2", "t3code-1", "infra-3"]);
      expect(slots.waitsFor({ project: "t3code", expected: 0, run: 0 })).toContain(
        "3 of 3 busy (+1 deploy or preview)",
      );
      yield* Deferred.succeed(hold, undefined);
    }),
  );

  it.effect(
    "gives a freed slot to another project's step before a deploy of a project at its share",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 3, perProject: 2, lane: 1 });
        const order: Array<string> = [];
        const holds = new Map<string, Deferred.Deferred<void>>();

        const job = (name: string, claim: Slots.Claim) =>
          Effect.gen(function* () {
            const hold = yield* Deferred.make<void>();
            holds.set(name, hold);

            return yield* Effect.forkChild(
              slots.with(
                claim,
                Effect.sync(() => order.push(name)).pipe(Effect.andThen(Deferred.await(hold))),
              ),
            );
          });

        const deploy = () => ({
          project: "infra",
          expected: minutes(1),
          run: 0,
          critical: true,
        });

        yield* job("infra-1", deploy());
        yield* job("infra-2", deploy());
        yield* job("t3code-1", { project: "t3code", expected: minutes(20), run: 0 });
        yield* job("infra-lane", deploy());
        yield* Effect.yieldNow;
        yield* job("infra-3", deploy());
        yield* job("t3code-2", { project: "t3code", expected: minutes(5), run: 0 });
        yield* Effect.yieldNow;
        expect(order).toEqual(["infra-1", "infra-2", "t3code-1", "infra-lane"]);
        yield* Deferred.succeed(holds.get("infra-1")!, undefined);
        yield* Effect.yieldNow;
        expect(order.slice(4)).toEqual(["t3code-2"]);

        for (const hold of holds.values()) yield* Deferred.succeed(hold, undefined);
      }),
  );
});

describe("pools that share this host's memory", () => {
  const GiB = 1024 ** 3;

  /** A plans pool and a tasks pool of `capacity` each, sharing a host whose memory `host.live` is. */
  const pools = (capacity: number, live: HostMemory.Live | null) => {
    const host = { live };
    const memory = Slots.hostGate({ live: () => host.live, each: 2 * GiB });

    return {
      host,
      memory,
      plans: Slots.make({ capacity, memory }),
      tasks: Slots.make({ capacity, lane: 1, memory }),
    };
  };

  it.effect(
    "keep the memory a claim parked aside reserved, for the agent on this host it waits for",
    () =>
      Effect.gen(function* () {
        const { plans, tasks } = pools(1, { free: 8 * GiB, pressure: 0 });
        const task = yield* harness(tasks);
        const room = yield* Deferred.make<void>();
        const drill = { project: "fleet", expected: minutes(5), run: 0, memory: 5 * GiB };

        yield* Effect.forkChild(
          plans.with(
            drill,
            plans.aside(drill, (park) => Effect.andThen(park, Deferred.await(room))),
          ),
        );

        yield* Effect.yieldNow;
        yield* task.job("test", {
          project: "t3code",
          expected: minutes(5),
          run: 0,
          memory: 4 * GiB,
        });
        yield* Effect.yieldNow;
        // The drill's VMs will need its 5 GiB once its agent grants it: 4 more don't fit into 8.
        expect(task.order).toEqual([]);
        yield* Deferred.succeed(room, undefined);
        yield* Deferred.succeed(task.hold, undefined);
      }),
  );

  it.effect("start the first job beside a claim parked aside that reserved none of the host", () =>
    Effect.gen(function* () {
      const { memory, plans, tasks } = pools(1, { free: 2 * GiB, pressure: 50 });
      const task = yield* harness(tasks);
      const room = yield* Deferred.make<void>();
      // Its reserve is on an agent elsewhere, so it reserves nothing here.
      const drill = { project: "fleet", expected: minutes(5), run: 0, memory: 0 };

      yield* Effect.forkChild(
        plans.with(
          drill,
          plans.aside(drill, (park) => Effect.andThen(park, Deferred.await(room))),
        ),
      );

      yield* Effect.yieldNow;
      yield* task.job("test", { project: "t3code", expected: minutes(5), run: 0, memory: 4 * GiB });
      yield* Effect.yieldNow;
      expect(task.order).toEqual(["test"]);
      yield* Deferred.succeed(room, undefined);
      yield* Deferred.succeed(task.hold, undefined);
      yield* Effect.yieldNow;
      expect(memory.admitted).toBe(0);
    }),
  );

  it.effect("start the first job of all of them however full the host, and no other", () =>
    Effect.gen(function* () {
      const { plans, tasks } = pools(2, { free: -3 * GiB, pressure: 70 });
      const plan = yield* harness(plans);
      const task = yield* harness(tasks);
      yield* task.job("test", { project: "t3code", expected: minutes(5), run: 0, memory: 4 * GiB });
      yield* plan.job("plan", { project: "studienbuch", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      expect([task.order, plan.order]).toEqual([["test"], []]);
      expect(plans.waitsFor({ project: "hopwatch", expected: 0, run: 0 })).toMatch(
        /the host stalls on memory \(70%\)$/,
      );
    }),
  );

  it.effect(
    "start no job beside others past the host's free memory, and one once it came free",
    () =>
      Effect.gen(function* () {
        const { host, memory, plans, tasks } = pools(3, { free: 6 * GiB, pressure: 0 });
        const plan = yield* harness(plans);
        const task = yield* harness(tasks);
        yield* task.job("a", { project: "t3code", expected: minutes(5), run: 0, memory: 3 * GiB });
        yield* Effect.yieldNow;
        // a's 3 GiB count in full beside what is free, in every pool: 4 more don't fit into 6.
        yield* plan.job("b", {
          project: "studienbuch",
          expected: minutes(5),
          run: 0,
          memory: 4 * GiB,
        });
        yield* Effect.yieldNow;
        expect(plan.order).toEqual([]);
        expect(
          plans.waitsFor({ project: "hopwatch", expected: 0, run: 0, memory: 4 * GiB }),
        ).toMatch(/the host has 3\.0 GiB free for its 4\.0 GiB$/);

        host.live = { free: 7 * GiB, pressure: 0 };
        memory.poke();
        yield* Effect.yieldNow;
        expect(plan.order).toEqual(["b"]);
        // A job without an expected peak reserves the host's `each`: 3 + 4 + 2 is past 7.
        yield* task.job("c", { project: "hopwatch", expected: minutes(1), run: 0 });
        yield* Effect.yieldNow;
        expect(task.order).toEqual(["a"]);
      }),
  );

  it.effect("start a waiting job of one once a job of another ended", () =>
    Effect.gen(function* () {
      const { plans, tasks } = pools(2, { free: 5 * GiB, pressure: 0 });
      const plan = yield* harness(plans);
      const task = yield* harness(tasks);
      yield* task.job("test", { project: "t3code", expected: minutes(5), run: 0, memory: 4 * GiB });
      yield* Effect.yieldNow;
      yield* plan.job("plan", {
        project: "studienbuch",
        expected: minutes(1),
        run: 0,
        memory: 2 * GiB,
      });
      yield* Effect.yieldNow;
      expect(plan.order).toEqual([]);
      yield* Deferred.succeed(task.hold, undefined);
      yield* Effect.yieldNow;
      expect(plan.order).toEqual(["plan"]);
    }),
  );

  it.effect("let a deploy through whatever the host's memory, but no other critical work", () =>
    Effect.gen(function* () {
      const { tasks } = pools(2, { free: 0, pressure: 0 });
      const { order, job } = yield* harness(tasks);
      yield* job("test", { project: "t3code", expected: minutes(5), run: 0, memory: 4 * GiB });
      yield* job("preview", {
        project: "studienbuch",
        expected: minutes(1),
        run: 0,
        critical: true,
        memory: 1 * GiB,
      });
      yield* job("deploy", {
        project: "fleet",
        expected: minutes(1),
        run: 0,
        critical: true,
        deploy: true,
        memory: 1 * GiB,
      });
      yield* Effect.yieldNow;
      expect(order).toEqual(["test", "deploy"]);
    }),
  );

  it.effect(
    "give the one job the host has room for to the claim that goes first in any of them",
    () =>
      Effect.gen(function* () {
        // One job at a time: the host stalls on memory.
        const { memory, plans, tasks } = pools(2, { free: 20 * GiB, pressure: 70 });
        const plan = yield* harness(plans);
        const task = yield* harness(tasks);
        yield* plan.job("plan-1", { project: "app", expected: minutes(1), run: 0 });
        yield* Effect.yieldNow;
        // A critical task waits, then another plan queues after it, in the pool made first.
        yield* task.job("deploy-check", {
          project: "fleet",
          expected: minutes(5),
          run: 0,
          critical: true,
        });
        yield* Effect.yieldNow;
        yield* plan.job("plan-2", { project: "studienbuch", expected: minutes(1), run: 0 });
        yield* Effect.yieldNow;
        expect([plan.order, task.order]).toEqual([["plan-1"], []]);

        // plan-1 ends: the critical task goes first, not the plans pool's next claim.
        yield* Deferred.succeed(plan.hold, undefined);
        yield* Effect.yieldNow;
        expect([plan.order, task.order]).toEqual([["plan-1"], ["deploy-check"]]);
        expect(memory.admitted).toBe(1);
      }),
  );

  it.effect("offer each pool's oldest claim, not the one its own queue puts first", () =>
    Effect.gen(function* () {
      const { plans, tasks } = pools(2, { free: 20 * GiB, pressure: 70 });
      const started: Array<string> = [];

      /** A job that runs until its own release. */
      const job = (slots: Slots.Slots, name: string, claim: Slots.Claim) =>
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          yield* Effect.forkChild(
            slots.with(
              claim,
              Effect.sync(() => started.push(name)).pipe(Effect.andThen(Deferred.await(release))),
            ),
          );

          return release;
        });

      const running = yield* job(tasks, "running", {
        project: "app",
        expected: minutes(1),
        run: 0,
      });

      yield* Effect.yieldNow;
      // Sol's case: an old long task, a plan, then a short task, which the tasks' own queue puts first.
      yield* job(tasks, "long", { project: "fleet", expected: minutes(60), run: 0 });
      yield* job(plans, "plan", { project: "studienbuch", expected: minutes(1), run: 0 });
      yield* job(tasks, "short", { project: "hopwatch", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      expect(started).toEqual(["running"]);

      yield* Deferred.succeed(running, undefined);
      yield* Effect.yieldNow;
      expect(started).toEqual(["running", "long"]);
    }),
  );

  it.effect("offer a pool's critical claim even while its project is over its share", () =>
    Effect.gen(function* () {
      // No room beside fleet's running task, which holds fleet's share of the tasks, until there is room
      // for one more 1 GiB job.
      const host = { live: { free: 1 * GiB, pressure: 0 } };
      const memory = Slots.hostGate({ live: () => host.live, each: GiB });
      const plans = Slots.make({ capacity: 2, memory });
      const tasks = Slots.make({ capacity: 3, perProject: 1, lane: 1, memory });
      const plan = yield* harness(plans);
      const task = yield* harness(tasks);
      yield* task.job("fleet-test", {
        project: "fleet",
        expected: minutes(5),
        run: 0,
        memory: GiB,
      });
      yield* Effect.yieldNow;
      // Sol's case: a critical task of fleet, a plan, then a task of another project within its share.
      yield* task.job("fleet-deploy-check", {
        project: "fleet",
        expected: minutes(5),
        run: 0,
        critical: true,
        memory: GiB,
      });
      yield* plan.job("plan", {
        project: "studienbuch",
        expected: minutes(1),
        run: 0,
        memory: GiB,
      });
      yield* task.job("app-test", { project: "app", expected: minutes(1), run: 0, memory: GiB });
      yield* Effect.yieldNow;
      expect([plan.order, task.order]).toEqual([[], ["fleet-test"]]);

      host.live = { free: 2 * GiB, pressure: 0 };
      memory.poke();
      yield* Effect.yieldNow;
      expect([plan.order, task.order]).toEqual([[], ["fleet-test", "fleet-deploy-check"]]);
    }),
  );

  it.effect("say what waits ahead in the order the host admits them", () =>
    Effect.gen(function* () {
      const { tasks } = pools(2, { free: 20 * GiB, pressure: 70 });
      const task = yield* harness(tasks);
      yield* task.job("running", { project: "app", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      const long: Slots.Claim = { project: "fleet", expected: minutes(60), run: 0 };
      yield* task.job("long", long);
      yield* task.job("short", { project: "hopwatch", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      // The older long task starts next, so nothing waits ahead of it, whatever the short one's runtime.
      expect(tasks.waitsFor(long)).not.toMatch(/ahead/);
    }),
  );

  it.effect("count the claims of the host's other pools that go first", () =>
    Effect.gen(function* () {
      // Sol's case: an older plan waits for the host's only room beside the task's.
      const { plans, tasks } = pools(2, { free: 20 * GiB, pressure: 70 });
      const plan = yield* harness(plans);
      const task = yield* harness(tasks);
      yield* task.job("running", { project: "app", expected: minutes(1), run: 0 });
      yield* Effect.yieldNow;
      yield* plan.job("plan", { project: "studienbuch", expected: minutes(1), run: 0 });
      const waiting: Slots.Claim = { project: "fleet", expected: minutes(1), run: 0 };
      yield* task.job("waiting", waiting);
      yield* Effect.yieldNow;
      expect(tasks.waitsFor(waiting)).toMatch(/; 1 ahead;/);
    }),
  );

  it.effect("start only the first job while the host can't read its memory", () =>
    Effect.gen(function* () {
      const { tasks } = pools(2, null);
      const { order, job } = yield* harness(tasks);
      yield* job("a", { project: "t3code", expected: minutes(5), run: 0, memory: 1 * GiB });
      yield* job("b", { project: "hopwatch", expected: minutes(5), run: 0, memory: 1 * GiB });
      yield* Effect.yieldNow;
      expect(order).toEqual(["a"]);
      expect(tasks.waitsFor({ project: "dash", expected: 0, run: 0 })).toMatch(
        /can't read its memory, so only its first job starts$/,
      );
    }),
  );
});

describe("fairly", () => {
  it("lets a claim that waited an hour past what it takes go whatever its project's load", () => {
    const claim = (project: string, expected: number, since: number, seq: number) => ({
      project,
      expected,
      run: 0,
      since,
      seq,
    });

    const shard = claim("t3code", minutes(5), 0, 1);
    const fmt = claim("studienbuch", 5_000, minutes(60), 2);
    const load = (w: { readonly project: string }) => (w.project === "t3code" ? 3 : 0);
    expect(Slots.fairly([shard, fmt], minutes(60), load)).toBe(fmt);
    expect(Slots.fairly([shard, fmt], minutes(66), load)).toBe(shard);

    // Nor does critical work hold it back.
    const preview = { ...claim("studienbuch", 5_000, minutes(66), 3), critical: true };
    expect(Slots.fairly([shard, fmt, preview], minutes(66), load)).toBe(shard);
    expect(Slots.fairly([fmt, preview], minutes(66), load)).toBe(preview);
  });
});

describe("foremost", () => {
  const claim = (
    since: number,
    fields: {
      main?: boolean;
      critical?: boolean;
      head?: () => boolean;
      release?: () => boolean;
    } = {},
  ) => ({
    project: "app",
    expected: 0,
    run: 0,
    seq: 0,
    since: minutes(since),
    ...fields,
  });

  it("changes no order while no push to a default branch waits", () => {
    const claims = [claim(0), claim(500)];
    expect(Slots.foremost(claims)).toBe(claims);
  });

  it("puts a push's critical claims first, then its others, whatever they waited", () => {
    const checks = claim(0, { main: true });
    const build = claim(400, { main: true, critical: true });
    const preview = claim(300, { critical: true });
    expect(Slots.foremost([preview, checks, build])).toEqual([build]);
    expect(Slots.foremost([preview, checks])).toEqual([checks]);
  });

  it("puts a release check's claims level with a push's critical ones, before its others", () => {
    const checks = claim(0, { main: true });
    const deploy = claim(100, { main: true, critical: true });
    const release = claim(200, { release: () => true });
    expect(Slots.foremost([checks, deploy, release])).toEqual([deploy, release]);
    expect(Slots.foremost([checks, release])).toEqual([release]);
  });

  it("puts a deploy's step before a release check's that queued later", () => {
    const deploy = claim(0, { main: true, critical: true });
    const release = claim(50, { release: () => true });
    expect(Slots.fairly([release, deploy], minutes(60), () => 0)).toBe(deploy);
    expect(
      Slots.fairly([{ ...release, since: minutes(-1) }, deploy], minutes(60), () => 0),
    ).not.toBe(deploy);
  });

  it("puts a claim there only while a release check waits for it", () => {
    let waits = false;
    const install = claim(100, { release: () => waits });
    const [older, checks] = [claim(0), claim(50, { main: true })];
    expect(Slots.foremost([older, install, checks])).toEqual([checks]);
    waits = true;
    expect(Slots.foremost([older, install, checks])).toEqual([install]);
  });

  it("puts a release check's claims after critical ones in the controller's pools, before older others", () => {
    const [older, preview] = [claim(0), claim(90, { critical: true })];
    const build = { ...claim(45, { release: () => true }), expected: minutes(40) };
    expect(Slots.first([older, build], minutes(91))).toBe(build);
    expect(Slots.first([older, build, preview], minutes(91))).toBe(preview);
  });

  it("puts a merge's head no further ahead than before", () => {
    const checks = claim(100, { main: true });
    const train = claim(0, { head: () => true });
    expect(Slots.foremost([train, checks])).toEqual([checks]);
  });

  it("puts only claims that queued three hours before a push's ahead of it, however long it waits", () => {
    const build = claim(200, { main: true, critical: true });
    const [older, newer] = [claim(19), claim(21)];
    expect(Slots.foremost([newer, build, older])).toEqual([older]);
    expect(Slots.foremost([newer, build])).toEqual([build]);

    // Nor does an older push's claim, which may wait for another agent, take a newer one along.
    const late = claim(240, { main: true, critical: true });
    const early = claim(120, { main: true, critical: true });
    const pr = claim(0);
    expect(Slots.foremost([pr, late, early])).toEqual([early]);
    expect(Slots.foremost([pr, late])).toEqual([pr]);
  });
});

describe("a build's expected time", () => {
  it("follows how many derivations it would build against how many the step usually builds, never above its usual time", () => {
    const usual = minutes(50);
    // infra's m1 for a one-file change builds 6 derivations; its last builds, after flake updates, 300.
    expect(sized(usual, 6, 300)).toBe(minutes(1));
    expect(sized(usual, 900, 300)).toBe(usual);
    expect(sized(usual, 0, 300)).toBe(0);
    expect(sized(usual, null, 300)).toBe(usual);
    expect(sized(usual, 6, undefined)).toBe(usual);
  });

  it("reads the count from nix-store's dry run", () => {
    expect(
      toBuild(
        "these 12 derivations will be built:\n  /nix/store/a.drv\nthese 3 paths will be fetched (1 MiB download):\n",
      ),
    ).toBe(12);
    expect(toBuild("this derivation will be built:\n  /nix/store/a.drv\n")).toBe(1);
    expect(
      toBuild(
        "this path will be fetched (74.2 KiB download, 273.0 KiB unpacked):\n  /nix/store/b\n",
      ),
    ).toBe(0);
    expect(toBuild("")).toBe(null);
  });

  it.effect(
    "gives an agent's free slot to the waiting claim that goes first among those it may take",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1 });
        const { order, hold, job } = yield* harness(slots);

        const spill = (to: ReadonlyArray<string>) => ({
          to,
          pool: "trusted" as const,
          signal: Deferred.makeUnsafe<void>(),
        });

        const running = yield* job("running", { project: "a", expected: 0, run: 0 });
        const darwin = spill(["aarch64-darwin"]);
        const long = spill(["x86_64-linux", "aarch64-linux"]);
        const short = spill(["x86_64-linux", "aarch64-linux"]);
        yield* job("mac", { project: "a", expected: minutes(1), run: 0, spill: darwin });
        yield* job("long", { project: "a", expected: minutes(10), run: 0, spill: long });
        yield* job("short", { project: "a", expected: minutes(2), run: 0, spill: short });
        const stays = yield* job("stays", { project: "a", expected: minutes(5), run: 0 });
        yield* Effect.yieldNow;
        expect(slots.usage().waiting).toBe(4);

        expect(slots.spill("aarch64-linux")).not.toBeNull();
        expect(Deferred.isDoneUnsafe(short.signal)).toBe(true);
        expect(slots.spill("aarch64-linux")).not.toBeNull();
        expect(Deferred.isDoneUnsafe(long.signal)).toBe(true);
        // The Mac's claim and the one without a spill stay for an agent that may take them, or for a slot here.
        expect(slots.spill("aarch64-linux")).toBeNull();
        expect(Deferred.isDoneUnsafe(darwin.signal)).toBe(false);
        expect(slots.usage().waiting).toBe(2);

        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(running);
        yield* Fiber.join(stays);
        expect(order).toEqual(["running", "mac", "stays"]);
      }),
  );

  it.effect(
    "spills critical claims first, then a claim of the project that runs the fewest jobs on agents",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1 });
        const { hold, job } = yield* harness(slots);

        const spill = () => ({
          to: ["x86_64-linux"],
          pool: "trusted" as const,
          signal: Deferred.makeUnsafe<void>(),
        });

        const running = yield* job("running", { project: "other", expected: 0, run: 0 });
        const shard = spill();
        yield* job("shard", { project: "t3code", expected: minutes(5), run: 1, spill: shard });
        yield* TestClock.adjust(minutes(20));
        const fmt = spill();
        yield* job("fmt", { project: "studienbuch", expected: 5_000, run: 2, spill: fmt });
        yield* Effect.yieldNow;

        // The shard waited 15 minutes past what it takes, but t3code runs three jobs on agents.
        const load = (claim: Slots.Claim) => (claim.project === "t3code" ? 3 : 0);
        expect(slots.spill("x86_64-linux", false, ["trusted"], () => true, load)).not.toBeNull();
        expect(Deferred.isDoneUnsafe(fmt.signal)).toBe(true);
        expect(Deferred.isDoneUnsafe(shard.signal)).toBe(false);

        // Critical work goes first, whatever its project's load.
        const preview = spill();
        yield* job("preview", {
          project: "t3code",
          expected: minutes(5),
          run: 3,
          critical: true,
          spill: preview,
        });
        yield* Effect.yieldNow;
        expect(slots.spill("x86_64-linux", false, ["trusted"], () => true, load)).not.toBeNull();
        expect(Deferred.isDoneUnsafe(preview.signal)).toBe(true);
        expect(Deferred.isDoneUnsafe(shard.signal)).toBe(false);

        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(running);
      }),
  );

  it.effect("spills only a claim whose expected memory fits the agent's room", () =>
    Effect.gen(function* () {
      const slots = Slots.make({ capacity: 1 });
      const { hold, job } = yield* harness(slots);

      const spill = (memory: number | null) => ({
        to: ["x86_64-linux"],
        pool: "trusted" as const,
        signal: Deferred.makeUnsafe<void>(),
        memory,
      });

      const running = yield* job("running", { project: "a", expected: 0, run: 0 });
      const big = spill(4);
      const small = spill(1);
      yield* job("big", { project: "a", expected: minutes(1), run: 0, spill: big });
      yield* job("small", { project: "a", expected: minutes(2), run: 0, spill: small });
      yield* Effect.yieldNow;

      // The big one goes first in the queue, but only the small one fits into 2.
      expect(slots.spill("x86_64-linux", false, ["trusted"], (m) => (m ?? 0) <= 2)).toEqual({
        memory: 1,
        project: "a",
      });
      expect(Deferred.isDoneUnsafe(small.signal)).toBe(true);
      expect(Deferred.isDoneUnsafe(big.signal)).toBe(false);
      expect(slots.spill("x86_64-linux", false, ["trusted"], (m) => (m ?? 0) <= 2)).toBeNull();

      yield* Deferred.succeed(hold, undefined);
      yield* Fiber.join(running);
    }),
  );

  it.effect(
    "spills a pull request's claim only to an agent that runs pull requests' jobs, and lists what may spill",
    () =>
      Effect.gen(function* () {
        const slots = Slots.make({ capacity: 1 });
        const { hold, job } = yield* harness(slots);

        const spill = (pool: "pr" | "trusted") => ({
          to: ["aarch64-linux", "x86_64-linux"],
          pool,
          signal: Deferred.makeUnsafe<void>(),
        });

        const running = yield* job("running", { project: "a", expected: 0, run: 0 });
        const pr = spill("pr");
        const push = spill("trusted");
        yield* job("pr", { project: "a", expected: minutes(1), run: 0, spill: pr });
        yield* job("push", { project: "a", expected: minutes(2), run: 0, spill: push });
        yield* Effect.yieldNow;
        expect(slots.spilling()).toEqual([
          { to: ["aarch64-linux", "x86_64-linux"], pool: "pr", memory: null },
          { to: ["aarch64-linux", "x86_64-linux"], pool: "trusted", memory: null },
        ]);

        // An agent that runs its workers itself takes only the push's, though the pull request's goes first.
        expect(slots.spill("x86_64-linux", false, ["trusted"])).not.toBeNull();
        expect(Deferred.isDoneUnsafe(push.signal)).toBe(true);
        expect(slots.spill("x86_64-linux", false, ["trusted"])).toBeNull();
        expect(slots.spill("x86_64-linux", false, ["pr", "fork", "trusted"])).not.toBeNull();
        expect(Deferred.isDoneUnsafe(pr.signal)).toBe(true);
        expect(slots.spilling()).toEqual([]);

        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(running);
      }),
  );
});
