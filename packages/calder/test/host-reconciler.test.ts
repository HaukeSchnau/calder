// Random traces against the host reconciler (Hosts.ts), the real service on a real database, in a world that
// outlives the controller: a host with its fence file and at most one switch, its agent that comes and goes,
// and the jobs journal. A restart drops everything the controller held in memory and starts a new one over
// the same database. Ported from the P3 prototype's check.mjs (bookmark prototype/p3-host-reconciler).
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Scope from "effect/Scope";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import { migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import type { ApplyJob, JobResult } from "#/Protocol.ts";
import { clientOf } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

type How = "ok" | "fail" | "lost";

/** An Apply job as the journal and the host's agent know it. */
interface Worker {
  readonly spec: ApplyJob;
  placed: boolean;
  /** What it reported once its switch ended, which reaches a controller while its agent is connected. */
  result: JobResult | null;
  /** Gone without a result. */
  lost: boolean;
}

interface Switch {
  readonly job: string;
  readonly system: string;
  readonly trial: string | null;
  readonly generation: number;
}

const passed: JobResult = { _tag: "Passed", value: null, outputs: {}, key: null };

const failed: JobResult = {
  _tag: "Failed",
  error: null,
  tag: "DeployFailed",
  message: "a probe failed; tower went back",
  key: null,
  outputs: {},
};

const probes = { units: [], urls: [], withinMs: 1000 };

const quiet = {
  deploying: () => [],
  log: () => () => Effect.void,
  abandon: () => Effect.void,
  pin: () => Effect.void,
  agentOf: () => "tower",
} satisfies Partial<Hosts.World>;

const events = [
  "trial",
  "cancel",
  "connect",
  "disconnect",
  "switch ok",
  "switch fail",
  "switch lost",
  "restart",
  "promote",
  "deploy",
  "retry",
  "hasty cancel",
  "promote crash",
  "placed unheard",
] as const;

type Event = (typeof events)[number];

const trace = (seed: number, steps: number) =>
  Effect.gen(function* () {
    const db = new DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    // Other fibers run before each statement, as they do while the controller's SQLite thread works.
    const sql = yield* clientOf(db, { yields: true });
    yield* Migrator.make({})({
      loader: Migrator.fromRecord(migrations),
      table: "calder_migrations",
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    let state = seed;

    const random = (n: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;

      return Math.floor((state / 0x80000000) * n);
    };

    // ------------------------------------------------------------------------ the world
    const host = { running: "sys-0", fence: 0, switching: null as Switch | null };
    let connected = false;
    const journal = new Map<string, Worker>();
    const broken: Array<string> = [];
    const starts = new Map<string, number>();
    const ended = new Map<string, How>();
    const trialFences: Array<number> = [];
    let jobs = 0;
    let promotions = 0;
    /** The system the binary cache keeps as the host's pin. */
    let pinned: string | undefined;

    const generations = new Map<number, { readonly system: string; readonly ends: Array<How> }>();
    const applied: Array<number> = [];
    const waits = new Map<string, { readonly generation: number; outcome?: JobResult | null }>();

    // The steps that asked for trials: what each got, and how each is cancelled.
    const asked: Array<string> = [];
    const outcomes = new Map<string, JobResult | null>();
    // How often each trial's job was placed, and how often when its step was last retried.
    const placements = new Map<string, number>();
    const retriedAt = new Map<string, number>();
    const startedAt = new Map<string, number>();
    // Trials cancelled before any agent took them.
    const cancelledFirst = new Set<string>();
    const cancels = new Map<string, Deferred.Deferred<void>>();

    interface Incarnation {
      readonly scope: Scope.Closeable;
      readonly waiting: Array<{
        readonly id: string;
        readonly onPlacing: (job: string, records: boolean) => Effect.Effect<void>;
      }>;
      readonly followers: Map<string, Deferred.Deferred<JobResult>>;
      hosts: Hosts.Hosts["Service"] | undefined;
    }

    const newest = () => Math.max(0, ...generations.keys());

    const synced = Effect.gen(function* () {
      const rows = yield* sql<{
        generation: number;
        system: string;
      }>`select generation, system from host_generations order by generation`.pipe(Effect.orDie);

      for (const { generation, system } of rows)
        if (!generations.has(generation)) generations.set(generation, { system, ends: [] });
    });

    /** Hands each worker's result, or its loss, to the controller that follows it, while the agent is connected. */
    const deliver = (now: Incarnation) =>
      Effect.gen(function* () {
        if (!connected) return;

        for (const [id, worker] of journal) {
          const follower = now.followers.get(id);

          if (follower === undefined) continue;

          if (worker.result !== null) yield* Deferred.succeed(follower, worker.result);
          else if (worker.lost)
            yield* Deferred.succeed(follower, {
              _tag: "Lost",
              message: "the agent lost the worker",
            });
        }
      });

    /** The worker starts on the host: its fence file refuses an older fence and takes the same one again. */
    const begin = (id: string) => {
      const worker = journal.get(id)!;

      if (host.switching !== null)
        broken.push(`${id} started while ${host.switching.job} switches`);

      if (host.fence > worker.spec.fence) {
        worker.result = { _tag: "Died", message: "refused by the host's fence" };

        return;
      }

      // Each trial is its own run's, and leaves the host's fence as it was.
      const trial = worker.spec.trial?.run ?? null;

      if (trial === null) {
        host.fence = worker.spec.fence;
        applied.push(worker.spec.fence);
      } else trialFences.push(worker.spec.fence);

      if (trial !== null) starts.set(trial, (starts.get(trial) ?? 0) + 1);
      host.switching = {
        job: id,
        system: worker.spec.system,
        trial,
        generation: worker.spec.fence,
      };
    };

    /** Agents journals the placement, then tells the reconciler, then the agent: a withdrawal may come between. */
    const placing = (
      now: Incarnation,
      id: string,
      onPlacing: (job: string, records: boolean) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const worker = journal.get(id)!;
        worker.placed = true;
        yield* Effect.yieldNow;

        // One whose placing failed never reaches the agent, and comes back lost.
        if (Exit.isFailure(yield* Effect.exit(onPlacing(id, true)))) {
          journal.delete(id);
          const follower = now.followers.get(id);

          if (follower !== undefined)
            yield* Deferred.succeed(follower, {
              _tag: "Lost",
              message: "the agent lost the worker",
            });

          return;
        }

        if (worker.spec.trial !== null) {
          const key = worker.spec.trial.run;
          placements.set(key, (placements.get(key) ?? 0) + 1);

          if (cancelledFirst.has(key)) broken.push(`${key}'s trial started after it was cancelled`);
        }

        begin(id);
      });

    const place = (now: Incarnation) =>
      Effect.gen(function* () {
        while (connected && now.waiting.length > 0) {
          const { id, onPlacing } = now.waiting.shift()!;
          yield* placing(now, id, onPlacing);
        }

        yield* deliver(now);
      });

    const incarnate = Effect.gen(function* () {
      const scope = yield* Scope.make();

      const now: Incarnation = {
        scope,
        waiting: [],
        followers: new Map(),
        hosts: undefined,
      };

      const world: Hosts.World = {
        ...quiet,
        abandon: (id) => Effect.sync(() => void journal.delete(id)),
        pin: (_host, system) => Effect.sync(() => void (pinned = system)),
        run: (spec, options) =>
          Effect.gen(function* () {
            // Jobs journals the job before an agent may take it.
            yield* Effect.yieldNow;
            const id = `job-${++jobs}`;
            journal.set(id, { spec, placed: false, result: null, lost: false });
            const done = Deferred.makeUnsafe<JobResult>();
            now.followers.set(id, done);
            now.waiting.push({ id, onPlacing: options.onPlacing });
            yield* place(now);

            // A job no agent took has no worker, and the next controller drops it (Jobs.ts adoption); one
            // withdrawn while it waits ends so too, and one an agent took meanwhile runs.
            const drop = Effect.sync(() => {
              const at = now.waiting.findIndex((w) => w.id === id);

              if (at >= 0) now.waiting.splice(at, 1);

              if (journal.get(id)?.placed === false) journal.delete(id);
            });

            const gaveUp = options.withdraw.pipe(
              Effect.andThen(
                Effect.suspend(() => (journal.get(id)?.placed === true ? Effect.never : drop)),
              ),
              Effect.as<JobResult>({ _tag: "Lost", message: "withdrawn" }),
            );

            const result = yield* Effect.raceFirst(Deferred.await(done), gaveUp).pipe(
              Effect.onInterrupt(() => drop),
            );

            return { result, id };
          }),
        adopted: () =>
          [...journal].flatMap(([id, worker]) =>
            worker.placed ? [{ id, spec: worker.spec }] : [],
          ),
        reattach: (id) =>
          Effect.gen(function* () {
            const done = Deferred.makeUnsafe<JobResult>();
            now.followers.set(id, done);
            yield* deliver(now);

            return yield* Deferred.await(done);
          }),
        forget: (id) => Effect.sync(() => void journal.delete(id)),
      };

      now.hosts = yield* Hosts.make(world, () => 0).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(SqlClient.SqlClient, sql),
      );

      return now;
    });

    let now = yield* incarnate;
    // Whichever controller runs when the trace ends, also on a violation, stops before the database closes.
    yield* Effect.addFinalizer(() => Effect.suspend(() => Scope.close(now.scope, Exit.void)));

    const settle = Effect.gen(function* () {
      for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
    });

    /** A step asks for its trial, again after a restart, as the step's run resumes. */
    const ask = (key: string) =>
      now
        .hosts!.trial({
          host: "tower",
          system: `sys-${key}`,
          probes,
          run: key,
          step: "drill",
          publish: Effect.undefined,
          onEvent: () => Effect.void,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop: Deferred.await(cancels.get(key)!),
        })
        .pipe(
          Effect.tap((outcome) => Effect.sync(() => outcomes.set(key, outcome))),
          Effect.forkIn(now.scope),
        );

    /** With `cut`, the promotion's second branch check, after its pin, completes `cut` and never answers. */
    const promote = (
      key: string,
      number: number,
      waiting: boolean,
      cut?: Deferred.Deferred<void>,
    ) =>
      Effect.gen(function* () {
        let checks = 0;

        const promoted = yield* now.hosts!.promote({
          host: "tower",
          system: `sys-${key}`,
          probes,
          project: "fleet",
          run: { id: key, number, revision: "r" },
          step: "deploy-tower",
          stale: Effect.suspend(() =>
            cut === undefined || checks++ === 0
              ? Effect.undefined
              : Deferred.succeed(cut, undefined).pipe(Effect.andThen(Effect.never)),
          ),
          pin: (system) => Effect.sync(() => void (pinned = system)).pipe(Effect.as(undefined)),
          stop: Effect.never,
        });

        if (promoted._tag !== "Promoted")
          return void broken.push(`${key} wasn't promoted: ${promoted._tag}`);

        if (!waiting) return;
        const wait = waits.get(key) ?? { generation: promoted.generation };
        waits.set(key, wait);

        const outcome = yield* now.hosts!.applied({
          host: "tower",
          generation: promoted.generation,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop: Effect.never,
        });

        wait.outcome = outcome;
      }).pipe(Effect.forkIn(now.scope));

    const endSwitch = (how: How) =>
      Effect.gen(function* () {
        const sw = host.switching;

        if (sw === null) return;
        host.switching = null;

        if (how === "ok") host.running = sw.system;

        if (sw.trial === null) {
          yield* synced;
          generations.get(sw.generation)?.ends.push(how);
        } else ended.set(sw.trial, how);
        const worker = journal.get(sw.job);

        if (worker === undefined) return;

        if (how === "lost") worker.lost = true;
        else worker.result = how === "ok" ? passed : failed;
        yield* deliver(now);
      });

    const cancel = (key: string) =>
      Effect.gen(function* () {
        // No agent took it yet, so it must never start.
        if (![...journal.values()].some((w) => w.placed && w.spec.trial?.run === key))
          cancelledFirst.add(key);
        yield* Deferred.succeed(cancels.get(key)!, undefined);
      });

    const act = (event: Event): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (event) {
          case "trial": {
            const key = `run-${asked.length + 1}`;
            asked.push(key);
            cancels.set(key, Deferred.makeUnsafe<void>());
            yield* ask(key);

            return;
          }

          case "cancel": {
            const open = asked.filter((key) => !outcomes.has(key));

            if (open.length > 0) yield* cancel(open[random(open.length)]!);

            return;
          }

          case "hasty cancel": {
            // A run cancelled a few scheduler turns after its trial was asked for, wherever that left it.
            yield* act("trial");
            yield* Effect.forEach(Array.from({ length: random(8) }), () => Effect.yieldNow, {
              discard: true,
            });

            return yield* cancel(asked.at(-1)!);
          }

          case "promote":
          case "deploy": {
            promotions++;
            yield* promote(`fleet-${promotions}`, promotions, event === "deploy");

            return;
          }

          case "promote crash": {
            // Its pin lands, and the controller stops before the promotion is recorded.
            promotions++;
            const cut = Deferred.makeUnsafe<void>();
            yield* promote(`fleet-${promotions}`, promotions, false, cut);
            yield* Deferred.await(cut);

            return yield* act("restart");
          }

          case "placed unheard": {
            // Agents journaled the placement, and the controller stopped before its row and its agent heard.
            const first = now.waiting.shift();

            if (first === undefined) return;
            journal.get(first.id)!.placed = true;

            return yield* act("restart");
          }

          case "connect":
            if (connected) return;
            connected = true;

            return yield* place(now);
          case "disconnect":
            connected = false;

            return;
          case "switch ok":
            return yield* endSwitch("ok");
          case "switch fail":
            return yield* endSwitch("fail");
          case "switch lost":
            return yield* endSwitch("lost");
          case "restart": {
            yield* Scope.close(now.scope, Exit.void);
            // The agent's connection was to the controller that is gone.
            connected = false;
            now = yield* incarnate;

            for (const key of asked.filter((k) => !outcomes.has(k))) yield* ask(key);

            for (const [key, wait] of waits)
              if (wait.outcome === undefined) yield* promote(key, Number(key.slice(6)), true);

            return;
          }

          case "retry": {
            // As Runs `retry` resets an ended step in its run: its trial runs again.
            const done = asked.filter((key) => outcomes.has(key));

            if (done.length === 0) return;
            const key = done[random(done.length)]!;
            yield* Hosts.retire(key, ["drill"]).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.orDie,
            );
            outcomes.delete(key);
            ended.delete(key);
            retriedAt.set(key, placements.get(key) ?? 0);
            startedAt.set(key, starts.get(key) ?? 0);
            cancelledFirst.delete(key);
            cancels.set(key, Deferred.makeUnsafe<void>());

            return yield* ask(key);
          }
        }
      });

    const check = (before: number, history: ReadonlyArray<Event>) => {
      const found = [...broken];

      if (host.fence < before) found.push(`the host's fence went from ${before} to ${host.fence}`);

      if (host.fence > newest())
        found.push(`the host's fence ${host.fence} is newer than any promotion drew (${newest()})`);

      for (const fence of trialFences)
        if (fence > newest())
          found.push(`a trial ran under fence ${fence}, which no promotion drew (${newest()})`);

      for (let i = 1; i < applied.length; i++)
        if (applied[i]! < applied[i - 1]!)
          found.push(`generation ${applied[i]} started after ${applied[i - 1]}`);

      for (const [generation, { ends }] of generations) {
        const fail = ends.indexOf("fail");

        if (fail >= 0 && applied.filter((g) => g === generation).length > fail + 1)
          found.push(`generation ${generation} switched again after it failed`);
      }

      // At most once per attempt of its step: since its last retry, or ever.
      for (const [key, count] of starts)
        if (count - (startedAt.get(key) ?? 0) > 1)
          found.push(
            `${key}'s trial started ${count - (startedAt.get(key) ?? 0)} times in one attempt`,
          );

      for (const [key, outcome] of outcomes) {
        const how = ended.get(key);

        if (outcome?._tag === "Passed" && how !== "ok")
          found.push(`${key} passed, but its switch ended ${how ?? "never"}`);

        if (outcome?._tag === "Failed" && how !== "fail")
          found.push(`${key} failed, but its switch ended ${how ?? "never"}`);

        if (outcome !== null && (placements.get(key) ?? 0) === retriedAt.get(key))
          found.push(`${key}'s retry got an outcome without a new trial`);
      }

      for (const [key, { generation, outcome }] of waits) {
        const ends = generations.get(generation)?.ends ?? [];

        if (outcome?._tag === "Passed" && !ends.includes("ok"))
          found.push(
            `${key} passed, but generation ${generation}'s switches ended ${ends.join(", ") || "never"}`,
          );

        if (outcome?._tag === "Failed" && !ends.includes("fail"))
          found.push(
            `${key} failed, but generation ${generation}'s switches ended ${ends.join(", ") || "never"}`,
          );

        if (outcome?._tag === "Skipped" && (ends.includes("ok") || ends.includes("fail")))
          found.push(
            `${key} gave way, though generation ${generation}'s switch ended ${ends.join(", ")}`,
          );
      }

      return found.length === 0 ? [] : [`${found.join("; ")} after ${history.join(" > ")}`];
    };

    const history: Array<Event> = [];

    for (let i = 0; i < steps; i++) {
      const event = events[random(events.length)]!;
      const before = host.fence;
      history.push(event);
      yield* act(event);
      yield* settle;
      yield* synced;
      const found = check(before, history);

      if (found.length > 0) return found;
    }

    // The host comes back and stays, and every switch passes.
    yield* act("connect");

    const quiet_ = () =>
      host.switching === null &&
      asked.every((k) => outcomes.has(k)) &&
      [...waits.values()].every((w) => w.outcome !== undefined);

    for (let i = 0; i < 40 && !quiet_(); i++) {
      yield* settle;
      yield* endSwitch("ok");
      yield* settle;
    }

    for (let i = 0; i < 4; i++) {
      yield* settle;
      yield* endSwitch("ok");
    }

    yield* settle;
    yield* synced;
    const found = check(host.fence, history);
    const open = asked.filter((key) => !outcomes.has(key));

    if (open.length > 0) found.push(`${open.join(", ")} never ended after ${history.join(" > ")}`);
    const waiting = [...waits].filter(([, w]) => w.outcome === undefined).map(([key]) => key);

    if (waiting.length > 0)
      found.push(`${waiting.join(", ")} still wait after ${history.join(" > ")}`);

    const want = generations.get(newest());

    if (want !== undefined && pinned !== want.system)
      found.push(
        `the host's pin names ${pinned}, not generation ${newest()}'s ${want.system}, after ${history.join(" > ")}`,
      );

    if (want !== undefined && !want.ends.includes("fail") && host.running !== want.system)
      found.push(
        `tower runs ${host.running}, not generation ${newest()}'s ${want.system}, after ${history.join(" > ")}`,
      );

    const [applying] = yield* sql<{
      n: number;
    }>`select count(*) as n from host_applies where status = 'applying'`.pipe(Effect.orDie);

    if (applying!.n > 0)
      found.push(`${applying!.n} applies stayed open after ${history.join(" > ")}`);

    if (journal.size > 0)
      found.push(`the journal kept ${[...journal.keys()].join(", ")} after ${history.join(" > ")}`);
    yield* Scope.close(now.scope, Exit.void);

    return found;
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer));

describe("the host reconciler", () => {
  it.live(
    "switches a host once at a time, follows its switches across restarts, and never moves its fence for a trial",
    () =>
      Effect.gen(function* () {
        const found: Array<string> = [];

        for (let seed = 1; seed <= 300 && found.length === 0; seed++)
          found.push(...(yield* trace(seed, 40)));

        expect(found).toEqual([]);
      }),
    120_000,
  );

  it.live(
    "runs a trial an agent took before its run was cancelled, and no trial an agent takes after",
    () =>
      Effect.gen(function* () {
        const db = new DatabaseSync(":memory:");
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        const sql = yield* clientOf(db);
        yield* Migrator.make({})({
          loader: Migrator.fromRecord(migrations),
          table: "calder_migrations",
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

        // Each Apply job the reconciler starts, as the step's agent is about to take it.
        const asked: Array<
          Deferred.Deferred<{
            readonly options: Parameters<Hosts.World["run"]>[1];
            readonly done: Deferred.Deferred<JobResult>;
          }>
        > = [Deferred.makeUnsafe(), Deferred.makeUnsafe()];

        let n = 0;

        const hosts = yield* Hosts.make({
          run: (_spec, options) =>
            Effect.gen(function* () {
              const done = Deferred.makeUnsafe<JobResult>();
              const id = `job-${n}`;
              yield* Deferred.succeed(asked[n++]!, { options, done });

              return { result: yield* Deferred.await(done), id };
            }),
          adopted: () => [],
          reattach: () => Effect.die(new Error("nothing to adopt")),
          forget: () => Effect.void,
          ...quiet,
        }).pipe(
          Effect.provideService(Scope.Scope, yield* Scope.Scope),
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        const trial = (run: string, stop: Deferred.Deferred<void>) =>
          hosts
            .trial({
              host: "tower",
              system: `/nix/store/${"b".repeat(32)}-nixos-system-tower-broken`,
              probes: { units: [], urls: [], withinMs: 1000 },
              run,
              step: "drill-tower",
              publish: Effect.undefined,
              onEvent: () => Effect.void,
              onStart: Effect.void,
              onWaiting: () => Effect.void,
              stop: Deferred.await(stop),
            })
            .pipe(Effect.forkChild);

        // Taken before the cancel: it runs, and the step gets its outcome.
        const first = Deferred.makeUnsafe<void>();
        const ran = yield* trial("fleet-1", first);
        const taken = yield* Deferred.await(asked[0]!);
        yield* taken.options.onPlacing("job-0", true);
        yield* Deferred.succeed(first, undefined);
        yield* taken.options.withdraw;
        yield* Deferred.succeed(taken.done, passed);
        expect(yield* Fiber.join(ran)).toEqual(passed);

        // Cancelled before an agent took it: the agent never hears of it, and the step gets none.
        const second = Deferred.makeUnsafe<void>();
        const withdrawn = yield* trial("fleet-2", second);
        const late = yield* Deferred.await(asked[1]!);
        yield* Deferred.succeed(second, undefined);
        yield* late.options.withdraw;
        expect(Exit.isFailure(yield* Effect.exit(late.options.onPlacing("job-1", true)))).toBe(
          true,
        );
        yield* Deferred.succeed(late.done, { _tag: "Lost", message: "the agent lost the worker" });
        expect(yield* Fiber.join(withdrawn)).toBeNull();

        const rows = yield* sql<{
          job: string;
          status: string;
        }>`select job, status from host_applies`;

        expect(rows).toEqual([{ job: "job-0", status: "applied" }]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "stores since when its host hadn't run what it should as a trial is placed, by its agent's reports alone",
    () =>
      Effect.gen(function* () {
        const system = (name: string) => `/nix/store/${name.repeat(32)}-nixos-system-tower`;

        const deployed = JSON.stringify({
          _tag: "Passed",
          value: {
            $calder: "@calder-ci/core/Deployed",
            value: {
              _tag: "Deployed",
              host: "tower",
              previous: "",
              current: system("a"),
              healthy: true,
              failedUnits: [],
            },
          },
          outputs: {},
          key: null,
        });

        /** The trial's row once its agent took it, after `agent` read the host switched to b by hand. */
        const stored = (agent: string) =>
          Effect.gen(function* () {
            const db = new DatabaseSync(":memory:");
            yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
            const sql = yield* clientOf(db);
            yield* Migrator.make({})({
              loader: Migrator.fromRecord(migrations),
              table: "calder_migrations",
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

            // The host applied a; then the agent read it on b after its last report on a at 30_000.
            yield* sql`insert into host_generations (host, generation, system, probes, project, run_id, run,
                step, revision, created_at)
              values ('tower', 1, ${system("a")}, ${JSON.stringify(probes)}, 'fleet', 'fleet-1', 1,
                'deploy-tower', 'r', 1000)`;
            yield* sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status,
                result, started_at, ended_at, records)
              values ('tower', 'apply', 1, ${system("a")}, 'job-a', 'fleet-1', 'deploy-tower', 'applied',
                ${deployed}, 10000, 15000, 1)`;
            yield* sql`insert into host_states (host, running, profile, pending, settled, agent, reported_at,
                desired_at)
              values ('tower', ${system("b")}, ${system("b")}, 0, '["job-a"]', ${agent}, 40000, 30000)`;

            const asked = Deferred.makeUnsafe<Parameters<Hosts.World["run"]>[1]>();

            const hosts = yield* Hosts.make({
              run: (_spec, options) =>
                Effect.andThen(Deferred.succeed(asked, options), Effect.never),
              adopted: () => [],
              reattach: () => Effect.die(new Error("nothing to adopt")),
              forget: () => Effect.void,
              ...quiet,
            }).pipe(
              Effect.provideService(Scope.Scope, yield* Scope.Scope),
              Effect.provideService(SqlClient.SqlClient, sql),
            );

            yield* hosts
              .trial({
                host: "tower",
                system: system("c"),
                probes,
                run: "fleet-2",
                step: "drill-tower",
                publish: Effect.undefined,
                onEvent: () => Effect.void,
                onStart: Effect.void,
                onWaiting: () => Effect.void,
                stop: Effect.never,
              })
              .pipe(Effect.forkChild);

            yield* (yield* Deferred.await(asked)).onPlacing("job-0", true);

            return yield* sql<{
              drift_before: number | null;
              drift_for: number | null;
            }>`select drift_before, drift_for from host_applies where job = 'job-0'`;
          }).pipe(Effect.scoped);

        expect(yield* stored("tower")).toEqual([{ drift_before: 30000, drift_for: 1 }]);

        // The agent that deployed the host before the config named another says nothing of now (21420).
        expect(yield* stored("old-tower")).toEqual([{ drift_before: null, drift_for: 1 }]);
      }).pipe(Effect.provide(Reactivity.layer)),
  );

  it.live(
    "runs a trial again whose worker never started it, unless its run stopped meanwhile",
    () =>
      Effect.gen(function* () {
        const db = new DatabaseSync(":memory:");
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        const sql = yield* clientOf(db);
        yield* Migrator.make({})({
          loader: Migrator.fromRecord(migrations),
          table: "calder_migrations",
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

        const apply = (run: string): ApplyJob => ({
          _tag: "Apply",
          host: "tower",
          fence: 0,
          system: `/nix/store/${"b".repeat(32)}-nixos-system-tower-broken`,
          probes: { units: [], urls: [], withinMs: 1000 },
          trial: { run, step: "drill-tower" },
        });

        // A row whose job the controller lost track of as it died, such as one whose worker was lost.
        yield* sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at)
          values ('tower', 'trial', 0, ${apply("fleet-3").system}, 'job-forgotten', 'fleet-3', 'drill-tower', 'applying', 0)`;

        // Two workers the last controller placed, whose agents heard of them, and which asked for their jobs
        // only after the restart.
        for (const [job, run] of [
          ["job-old", "fleet-1"],
          ["job-cancelled", "fleet-2"],
        ])
          yield* sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at)
            values ('tower', 'trial', 0, ${apply(run!).system}, ${job!}, ${run!}, 'drill-tower', 'applying', 0)`;

        const neverStarted = Deferred.makeUnsafe<null>();
        const asked: Array<Deferred.Deferred<JobResult>> = [];
        const started = yield* Queue.unbounded<string>();

        const hosts = yield* Hosts.make({
          run: (spec) =>
            Effect.gen(function* () {
              const done = Deferred.makeUnsafe<JobResult>();
              asked.push(done);
              yield* Queue.offer(started, spec.trial!.run);

              return { result: yield* Deferred.await(done), id: `job-${spec.trial!.run}` };
            }),
          adopted: () => [
            { id: "job-old", spec: apply("fleet-1") },
            { id: "job-cancelled", spec: apply("fleet-2") },
          ],
          reattach: () => Deferred.await(neverStarted),
          forget: () => Effect.void,
          ...quiet,
        }).pipe(
          Effect.provideService(Scope.Scope, yield* Scope.Scope),
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        const trial = (run: string, overrides: Partial<Hosts.Trial> = {}) =>
          hosts
            .trial({
              host: "tower",
              system: apply(run).system,
              probes: apply(run).probes,
              run,
              step: "drill-tower",
              publish: Effect.undefined,
              onEvent: () => Effect.void,
              onStart: Effect.void,
              onWaiting: () => Effect.void,
              stop: Effect.never,
              ...overrides,
            })
            .pipe(Effect.forkChild);

        const first = yield* trial("fleet-1");
        const cancelled = yield* hosts.settled("fleet-2", "drill-tower").pipe(Effect.forkChild);
        yield* Deferred.succeed(neverStarted, null);

        // The cancelled run's step gets nothing, and the other runs its trial afresh.
        expect(yield* Fiber.join(cancelled)).toBeUndefined();
        expect(yield* Queue.take(started)).toBe("fleet-1");
        yield* Deferred.succeed(asked[0]!, passed);
        expect(yield* Fiber.join(first)).toEqual(passed);

        // One whose worker may have switched before it was lost doesn't run again.
        const third = yield* trial("fleet-3");
        expect(yield* Fiber.join(third)).toEqual({
          _tag: "Died",
          message: "the controller restarted, and no agent runs its worker any more",
        });

        // A run that stops while its system is published gets no trial, though the publish then fails.
        const stop = Deferred.makeUnsafe<void>();
        const publishing = Deferred.makeUnsafe<string | undefined>();

        const fourth = yield* trial("fleet-4", {
          publish: Deferred.await(publishing),
          stop: Deferred.await(stop),
        });

        yield* Deferred.succeed(stop, undefined);
        yield* Deferred.succeed(publishing, "the binary cache doesn't answer");
        expect(yield* Fiber.join(fourth)).toBeNull();
        expect(asked).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
  it.live(
    "ends a trial whose job couldn't be written, as on a full disk, instead of leaving its step waiting",
    () =>
      Effect.gen(function* () {
        const db = new DatabaseSync(":memory:");
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        const sql = yield* clientOf(db);
        yield* Migrator.make({})({
          loader: Migrator.fromRecord(migrations),
          table: "calder_migrations",
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

        const full = new Error("ENOSPC: no space left on device, open '/run/calder/jobs/x.token'");

        const apply: ApplyJob = {
          _tag: "Apply",
          host: "tower",
          fence: 0,
          system: `/nix/store/${"b".repeat(32)}-nixos-system-tower-broken`,
          probes: { units: [], urls: [], withinMs: 1000 },
          trial: { run: "fleet-2", step: "drill-tower" },
        };

        // Its agent took the adopted one, whose row the last controller wrote.
        yield* sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, started_at)
          values ('tower', 'trial', 0, ${apply.system}, 'job-adopted', 'fleet-2', 'drill-tower', 'applying', 0)`;

        // Jobs fails writing a new job, and following one a restart left.
        const hosts = yield* Hosts.make({
          run: () => Effect.die(full),
          adopted: () => [{ id: "job-adopted", spec: apply }],
          reattach: () => Effect.die(full),
          forget: () => Effect.void,
          ...quiet,
        }).pipe(
          Effect.provideService(Scope.Scope, yield* Scope.Scope),
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        const died = {
          _tag: "Died",
          message: expect.stringContaining("ENOSPC: no space left on device"),
        };

        const trial = yield* hosts.trial({
          host: "tower",
          system: apply.system,
          probes: apply.probes,
          run: "fleet-1",
          step: "drill-tower",
          publish: Effect.undefined,
          onEvent: () => Effect.void,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop: Effect.never,
        });

        expect(trial).toEqual(died);
        expect(yield* hosts.settled("fleet-2", "drill-tower")).toEqual(died);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
});
