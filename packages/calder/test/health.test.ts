import type * as Hosts from "#/controller/Hosts.ts";
import { Deploy } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import {
  anchored,
  failing,
  hostGauges,
  lastPassed,
  load,
  type Streak,
  streaks,
} from "#/controller/Health.ts";
import * as Values from "#/Values.ts";
import { insertRun, insertStep, layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const push = '{"_tag":"Push","branch":"main"}';
const schedule = '{"_tag":"Schedule","cron":"0 * * * *"}';

/** Runs of `p` on main at 1, 2, 3, ..., each planned with the given step statuses. */
const runs = (
  ...list: ReadonlyArray<{
    readonly event?: string;
    readonly steps: Record<string, string>;
    readonly errored?: boolean;
  }>
) =>
  Effect.gen(function* () {
    for (const [i, run] of list.entries()) {
      const id = `p-${i + 1}`;
      yield* insertRun(id, {
        at: i + 1,
        branch: "main",
        event: run.event ?? push,
        planned: run.errored !== true,
        status: run.errored === true ? "errored" : "passed",
      });

      for (const [name, status] of Object.entries(run.steps))
        yield* insertStep(id, name, { status, finished: i + 1 });
    }

    return streaks(yield* load("p", "main", 0));
  });

describe("streaks", () => {
  it.effect(
    "counts a step's failed runs in a row until it passes, and leaves blocked and skipped steps out",
    () =>
      Effect.gen(function* () {
        const result = yield* runs(
          { steps: { build: "passed", placement: "failed", publish: "blocked" } },
          { steps: { build: "reused", placement: "died", publish: "blocked" } },
          { steps: { build: "reused", placement: "skipped", publish: "skipped" } },
          { steps: { build: "reused", placement: "failed", publish: "blocked" } },
        );

        expect(result).toEqual([
          { step: "placement", since: 1, firstRun: "p-1", runs: 3, endedAt: null, settled: false },
        ]);
        // Read a run at a time, it follows the streak back past the newest runs.
        expect(streaks(yield* load("p", "main", 0, 1))).toEqual(result);
      }).pipe(Effect.provide(layer)),
  );

  /** Runs of `p` on main at 1, 2, 3, ... with one step each, and the reason a run was stopped for. */
  const publishing = (
    ...list: ReadonlyArray<{
      readonly status: string;
      readonly errorTag?: string;
      readonly stopped?: string;
    }>
  ) =>
    Effect.gen(function* () {
      for (const [i, { status, errorTag, stopped }] of list.entries()) {
        const ended = status === "failed" || status === "died" ? "failed" : "cancelled";
        yield* insertRun(`p-${i + 1}`, {
          at: i + 1,
          branch: "main",
          planned: true,
          ...(stopped === undefined ? {} : { status: ended, error: stopped }),
        });
        yield* insertStep(`p-${i + 1}`, "publish", {
          status,
          finished: i + 1,
          ...(errorTag === undefined ? {} : { errorTag }),
        });
      }

      return streaks(yield* load("p", "main", 0));
    }).pipe(Effect.provide(layer));

  const publish = { step: "publish", runs: 1, endedAt: null, settled: false };

  it.effect(
    "starts no streak, nor goes on with one, when a step died in a run that was stopped",
    () =>
      Effect.gen(function* () {
        const died = { status: "died", stopped: "superseded by #2" };
        expect(yield* publishing(died, { status: "skipped", errorTag: "Skipped" })).toEqual([]);
        expect(yield* publishing({ status: "died" }, died, died)).toEqual([
          { ...publish, since: 1, firstRun: "p-1" },
        ]);
      }),
  );

  it.effect("starts a streak at a step that failed, also in a run that was stopped", () =>
    Effect.gen(function* () {
      expect(yield* publishing({ status: "died" })).toEqual([
        { ...publish, since: 1, firstRun: "p-1" },
      ]);
      expect(yield* publishing({ status: "failed", stopped: "superseded by #2" })).toEqual([
        { ...publish, since: 1, firstRun: "p-1" },
      ]);
    }),
  );

  it.effect(
    "ends a streak when the task says skipping is no failure, but not at a stale deploy's skip",
    () =>
      Effect.gen(function* () {
        const failed = { status: "failed" };
        expect(yield* publishing(failed, { status: "skipped", errorTag: "Skipped" })).toEqual([
          { ...publish, since: 1, firstRun: "p-1" },
        ]);
        expect(yield* publishing(failed, { status: "skipped", errorTag: "SkippedByTask" })).toEqual(
          [{ ...publish, since: 1, firstRun: "p-1", endedAt: 2 }],
        );
      }),
  );

  it.effect("ends a streak a dead step started once its run is stopped", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const streak = { ...publish, since: 1, firstRun: "p-1" };
      yield* insertRun("p-1", { at: 1, branch: "main", planned: true, status: "running" });
      yield* insertStep("p-1", "publish", { status: "died", finished: 1 });
      expect(yield* failing("p", "main", 0, 50)).toEqual([streak]);
      yield* sql`update runs set status = 'failed', error = 'superseded by #2' where id = 'p-1'`;
      expect(yield* failing("p", "main", 0, 100)).toEqual([
        { ...streak, runs: 0, endedAt: 100, settled: true },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("ends a streak when the step passes, and starts a new one when it fails again", () =>
    Effect.gen(function* () {
      const result = yield* runs(
        { steps: { deploy: "failed" } },
        { steps: { deploy: "failed" } },
        { steps: { deploy: "passed" } },
        { steps: { deploy: "failed" } },
        { steps: { deploy: "reused" } },
      );

      expect(result).toEqual([
        { step: "deploy", since: 4, firstRun: "p-4", runs: 1, endedAt: 5, settled: true },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "ends a step's streak once a newer run of the same event plans without it, but not one of another event",
    () =>
      Effect.gen(function* () {
        const result = yield* runs(
          { steps: { "deploy-old": "failed", "deploy-gitea": "failed" } },
          { event: schedule, steps: { "deploy-gitea": "failed" } },
          { steps: { "deploy-new": "passed", "deploy-gitea": "failed" } },
          { steps: { "deploy-new": "passed", "deploy-gitea": "failed" } },
        );

        expect(result).toEqual([
          {
            step: "deploy-gitea",
            since: 1,
            firstRun: "p-1",
            runs: 4,
            endedAt: null,
            settled: false,
          },
          { step: "deploy-old", since: 1, firstRun: "p-1", runs: 1, endedAt: 3, settled: false },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("counts a run that failed before it planned as its plan failing", () =>
    Effect.gen(function* () {
      const result = yield* runs(
        { steps: { test: "passed" } },
        { errored: true, steps: {} },
        { errored: true, steps: {} },
      );

      expect(result).toEqual([
        { step: "(plan)", since: 2, firstRun: "p-2", runs: 2, endedAt: null, settled: true },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads only trusted runs of the branch", () =>
    Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1, branch: "main", planned: true });
      yield* insertStep("p-1", "test", { status: "passed" });
      yield* insertRun("p-2", { at: 2, branch: "feature", planned: true });
      yield* insertStep("p-2", "test", { status: "failed" });
      yield* insertRun("p-3", {
        at: 3,
        branch: "main",
        trust: "pr",
        planned: true,
        event: '{"_tag":"Check","ref":"x","base":"main"}',
      });
      yield* insertStep("p-3", "test", { status: "failed" });
      expect(streaks(yield* load("p", "main", 0))).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps where a streak started once retention pruned that run, and not once a pass ended it",
    () =>
      Effect.gen(function* () {
        const failing = { step: "deploy", runs: 2, endedAt: null };
        const keep = (streak: Streak) => anchored("p", [streak], 100);
        expect(yield* keep({ ...failing, since: 1, firstRun: "p-1", settled: false })).toEqual([
          { ...failing, since: 1, firstRun: "p-1", settled: false },
        ]);
        // p-1 left the runs read: the oldest failure there is p-2 now, which can't tell where the streak started.
        expect(yield* keep({ ...failing, since: 2, firstRun: "p-2", settled: false })).toEqual([
          { ...failing, since: 1, firstRun: "p-1", settled: false },
        ]);
        expect(
          yield* keep({ ...failing, since: 2, firstRun: "p-2", settled: false, endedAt: 5 }),
        ).toEqual([{ ...failing, since: 1, firstRun: "p-1", settled: false, endedAt: 5 }]);
        // Months without a run: the next failure is all the runs read hold, and starts a streak of its own.
        expect(yield* keep({ ...failing, since: 90, firstRun: "p-9", settled: false })).toEqual([
          { ...failing, since: 90, firstRun: "p-9", settled: false },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  /** p-1's testflight passed and p-2's failed; `tick` is one export of the gauge, `set` changes a run's testflight. */
  const rerun = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertRun("p-1", { at: 1, branch: "main", planned: true });
    yield* insertStep("p-1", "testflight", { status: "passed", finished: 1 });
    yield* insertRun("p-2", { at: 2, branch: "main", planned: true });
    yield* insertStep("p-2", "testflight", { status: "failed", finished: 2 });

    return {
      tick: failing("p", "main", 0, 100),
      set: (run: string, status: string, finished: number | null) =>
        sql`update steps set status = ${status}, finished_at = ${finished} where run_id = ${run} and name = 'testflight'`,
      first: { step: "testflight", firstRun: "p-2", since: 2, settled: true },
    };
  });

  it.effect("keeps a streak's labels while its first failed step is rerun and fails again", () =>
    Effect.gen(function* () {
      const { tick, set, first } = yield* rerun;
      expect(yield* tick).toEqual([{ ...first, runs: 1, endedAt: null }]);

      // While the rerun waits or runs, a newer run's failure doesn't start the streak over.
      yield* set("p-2", "pending", null);
      yield* insertRun("p-3", { at: 3, branch: "main", planned: true });
      yield* insertStep("p-3", "testflight", { status: "failed", finished: 3 });
      expect(yield* tick).toEqual([{ ...first, runs: 2, endedAt: null }]);

      // The rerun fails later than the first attempt did.
      yield* set("p-2", "failed", 5);
      expect(yield* tick).toEqual([{ ...first, runs: 2, endedAt: null }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("ends a streak under its labels when a rerun of its only failure passes", () =>
    Effect.gen(function* () {
      const { tick, set, first } = yield* rerun;
      expect(yield* tick).toEqual([{ ...first, runs: 1, endedAt: null }]);
      yield* set("p-2", "pending", null);
      expect(yield* tick).toEqual([{ ...first, runs: 1, endedAt: null }]);
      yield* set("p-2", "passed", 6);
      const recovered = { ...first, runs: 0, endedAt: 100 };
      expect(yield* tick).toEqual([recovered]);
      // Its 0 holds while a recovered streak is exported, though no run shows the failure any more.
      expect(yield* tick).toEqual([recovered]);

      // A failure after that pass is a streak of its own, even in the same run.
      yield* set("p-2", "failed", 8);
      expect(yield* tick).toEqual([{ ...first, since: 8, runs: 1, endedAt: null }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a recovered streak's labels when its first failure is rerun", () =>
    Effect.gen(function* () {
      const { tick, set, first } = yield* rerun;
      yield* insertRun("p-3", { at: 3, branch: "main", planned: true });
      yield* insertStep("p-3", "testflight", { status: "passed", finished: 3 });
      const recovered = { ...first, runs: 1, endedAt: 3 };
      expect(yield* tick).toEqual([recovered]);
      yield* set("p-2", "pending", null);
      expect(yield* tick).toEqual([{ ...recovered, runs: 0 }]);
      yield* set("p-2", "passed", 6);
      expect(yield* tick).toEqual([{ ...recovered, runs: 0 }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a recovered streak's labels when a rerun moves its first failure", () =>
    Effect.gen(function* () {
      const { tick, set, first } = yield* rerun;

      for (const [i, status] of [
        [3, "failed"],
        [4, "passed"],
      ] as const) {
        yield* insertRun(`p-${i}`, { at: i, branch: "main", planned: true });
        yield* insertStep(`p-${i}`, "testflight", { status, finished: i });
      }

      expect(yield* tick).toEqual([{ ...first, runs: 2, endedAt: 4 }]);
      yield* set("p-2", "pending", null);
      expect(yield* tick).toEqual([{ ...first, runs: 1, endedAt: 4 }]);
      yield* set("p-2", "failed", 9);
      expect(yield* tick).toEqual([{ ...first, runs: 2, endedAt: 4 }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "ends the newest streak under its labels when a rerun passes it, though an older one shows again",
    () =>
      Effect.gen(function* () {
        const { tick, set } = yield* rerun;

        // Runs overlap: p-3's testflight passed after p-4's failed.
        for (const [i, status, finished] of [
          [3, "passed", 5],
          [4, "failed", 4],
        ] as const) {
          yield* insertRun(`p-${i}`, { at: i, branch: "main", planned: true });
          yield* insertStep(`p-${i}`, "testflight", { status, finished });
        }

        const newest = { step: "testflight", firstRun: "p-4", since: 4, settled: true };
        expect(yield* tick).toEqual([{ ...newest, runs: 1, endedAt: null }]);
        yield* set("p-4", "pending", null);
        expect(yield* tick).toEqual([{ ...newest, runs: 1, endedAt: null }]);
        yield* set("p-4", "passed", 9);
        expect(yield* tick).toEqual([{ ...newest, runs: 0, endedAt: 100 }]);
        expect(yield* tick).toEqual([{ ...newest, runs: 0, endedAt: 100 }]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("follows a failing step that only older runs have, until it passes", () =>
    Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1, branch: "main", planned: true, event: schedule });
      yield* insertStep("p-1", "nightly", { status: "passed" });
      yield* insertRun("p-2", { at: 2, branch: "main", planned: true, event: schedule });
      yield* insertStep("p-2", "nightly", { status: "failed" });

      for (const i of [3, 4, 5]) {
        yield* insertRun(`p-${i}`, { at: i, branch: "main", planned: true });
        yield* insertStep(`p-${i}`, "test", { status: "passed" });
      }

      expect(streaks(yield* load("p", "main", 0, 2))).toEqual([]);
      expect(streaks(yield* load("p", "main", 0, 2, ["nightly"]))).toEqual([
        { step: "nightly", since: 2, firstRun: "p-2", runs: 1, endedAt: null, settled: true },
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("lastPassed", () => {
  it.effect(
    "says when each step of the newest runs last passed, from the window's start for one that didn't",
    () =>
      Effect.gen(function* () {
        yield* insertRun("p-1", { at: 10, branch: "main", planned: true });
        yield* insertStep("p-1", "deploy-a", { status: "passed", finished: 11 });
        yield* insertStep("p-1", "deploy-old", { status: "passed", finished: 11 });
        yield* insertRun("p-2", { at: 20, branch: "main", planned: true, event: schedule });
        yield* insertStep("p-2", "deploy-a", { status: "skipped", finished: 21 });
        yield* insertStep("p-2", "deploy-b", { status: "skipped", finished: 21 });
        yield* insertRun("p-3", { at: 30, branch: "main", planned: true });
        yield* insertStep("p-3", "deploy-a", { status: "skipped", finished: 31 });
        yield* insertStep("p-3", "deploy-b", { status: "skipped", finished: 31 });
        // A pull request's run of the same branch doesn't count.
        yield* insertRun("p-4", { at: 40, branch: "main", trust: "pr", planned: true });
        yield* insertStep("p-4", "deploy-b", { status: "passed", finished: 41 });
        // A weekly schedule's run doesn't hide the hourly one's steps.
        yield* insertRun("p-5", {
          at: 50,
          branch: "main",
          planned: true,
          event: '{"_tag":"Schedule","cron":"17 7 * * 1"}',
        });
        yield* insertStep("p-5", "skill-upstreams", { status: "passed", finished: 51 });
        expect(yield* lastPassed("p", "main", 5)).toEqual([
          { step: "deploy-a", at: 11 },
          { step: "deploy-b", at: 5 },
          { step: "skill-upstreams", at: 51 },
        ]);
      }).pipe(Effect.provide(layer)),
  );
});

describe("hostGauges", () => {
  const sys = (n: number) => `/nix/store/${String(n).repeat(32)}-nixos-system`;

  const want = (host: string, generation: number) => ({
    host,
    generation,
    system: sys(generation),
    probes: { units: [], urls: [], withinMs: 0 },
    run: "fleet-1",
    number: 1,
    step: `deploy-${host}`,
    at: 60_000,
    driftBefore: null,
  });

  const ended = (
    generation: number,
    status: "applied" | "failed" | "died",
    current: number,
    id = generation,
  ) => ({
    id,
    job: `job-${id}`,
    records: true,
    driftBefore: null,
    driftFor: null,
    agentWent: false,
    kind: "apply" as const,
    generation,
    system: sys(generation),
    status,
    reason: "",
    run: "fleet-1",
    step: "deploy",
    result: {
      _tag: "Passed" as const,
      value: Values.encode(
        Deploy.Deployed.make({
          host: "tower",
          previous: "",
          current: sys(current),
          healthy: true,
          failedUnits: [],
        }),
      ),
      outputs: {},
      key: null,
    },
    startedAt: 100_000,
    endedAt: 120_000,
  });

  it("say what each host should run, and whether that failed there", () => {
    expect(
      hostGauges(
        { m1: { agent: "m1" }, "srv-1": { agent: "srv-1" }, tower: { agent: "tower" } },
        [want("srv-1", 2), want("tower", 3)],
        new Map([
          ["srv-1", [ended(2, "applied", 2)]],
          ["tower", [ended(3, "failed", 1)]],
        ]),
        [],
        200_000,
      ),
    ).toEqual([
      { host: "m1", generation: 0, failed: 0, died: 0, drift: 0 },
      { host: "srv-1", generation: 2, failed: 0, died: 0, drift: 0 },
      { host: "tower", generation: 3, failed: 1, died: 0, drift: 140 },
    ]);
  });

  it("say how many applies of what a host should run died in a row, as a system the cache couldn't serve", () => {
    const died = (...switches: ReadonlyArray<Hosts.Switch>) =>
      hostGauges(
        { mbp: { agent: "mbp" } },
        [want("mbp", 3)],
        new Map([["mbp", switches]]),
        [],
        200_000,
      )[0]!.died;

    expect(died()).toBe(0);
    expect(died(ended(3, "died", 1, 12), ended(3, "died", 1, 11), ended(3, "died", 1, 10))).toBe(3);
    // Only the desired generation's applies count, and one that applied ends the streak.
    expect(died(ended(3, "died", 1, 12), ended(2, "died", 1, 11), ended(2, "died", 1, 10))).toBe(1);
    expect(died(ended(3, "died", 1, 12), ended(3, "applied", 3, 11), ended(3, "died", 1, 10))).toBe(
      1,
    );
    // A worker its agent lost, as a laptop asleep, neither counts nor ends the streak.
    const went = (id: number) => ({ ...ended(3, "died", 1, id), agentWent: true });
    expect(died(went(14), ended(3, "died", 1, 13), went(12), ended(3, "died", 1, 11))).toBe(2);
    expect(died(went(12), went(11), went(10))).toBe(0);
    // A retry under way doesn't end the streak, or the gauge would drop to 0 at every attempt.
    const retrying = { ...ended(3, "died", 1, 13), status: "applying" as const, endedAt: null };
    expect(
      died(retrying, ended(3, "died", 1, 12), ended(3, "died", 1, 11), ended(3, "died", 1, 10)),
    ).toBe(3);
  });

  it("say how long each host hasn't run what it should, by the agent the config names for it", () => {
    const changed = (agent: string) => ({
      host: "srv-1",
      agent,
      system: { running: sys(9), profile: sys(9), pending: false, settled: ["job-2"] },
      reportedAt: 190_000,
      desiredAt: 150_000,
    });

    const drift = (agent: string) =>
      hostGauges(
        { "srv-1": { agent: "srv-1" } },
        [want("srv-1", 2)],
        new Map([["srv-1", [ended(2, "applied", 2)]]]),
        [changed(agent)],
        200_000,
      )[0]!.drift;

    expect(drift("srv-1")).toBe(50);
    expect(drift("srv-1-before")).toBe(0);
  });
});
