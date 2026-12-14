import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Scope from "effect/Scope";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import * as Agent from "#/Agent.ts";
import * as Cli from "#/Cli.ts";
import * as Agents from "#/controller/Agents.ts";
import { migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import { agentHandlers } from "#/controller/Remote.ts";
import { agentToken } from "#/Keys.ts";
import { AgentRpcs, type ApplyJob, type JobResult } from "#/Protocol.ts";
import { config } from "./config.ts";
import { clientOf } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

type Work = Rpc.Payload<Extract<RpcGroup.Rpcs<typeof AgentRpcs>, { readonly _tag: "work" }>>;

const decodeWork = Schema.decodeUnknownSync(
  AgentRpcs.requests.get("work")!.payloadSchema,
) as unknown as (input: unknown) => Work;

/** The `work` payload as the controller decodes an agent's JSON, so fields an older agent omits get their defaults. */
const sent = (fields: { readonly name: string } & Record<string, unknown>) =>
  decodeWork({
    token: agentToken("key", fields.name),
    platform: "x86_64-linux",
    slots: 0,
    running: [],
    build: "b",
    ...fields,
  });

const system = (n: number) => {
  const path = `/nix/store/${String(n).repeat(32)}-nixos-system-tower`;

  return { running: path, profile: path };
};

describe("host states", () => {
  it.live(
    "come from the deploying agent's connect, say unknown for an older agent, and ignore another agent's claim",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-hosts-"));
        writeFileSync(join(dir, "key"), "key");

        // A migrated database that says each time a host's state is written.
        const db = new DatabaseSync(":memory:");
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        yield* Migrator.make({})({
          loader: Migrator.fromRecord(migrations),
          table: "calder_migrations",
        }).pipe(Effect.provideService(SqlClient.SqlClient, yield* clientOf(db)), Effect.orDie);
        const written = yield* Queue.unbounded<void>();

        const sql = yield* clientOf(db, {
          around: (text, statement) =>
            text.includes("into host_states")
              ? Effect.tap(statement, () => Queue.offer(written, undefined))
              : statement,
        });

        // The controller's agent routes and Agents layer, on that database.
        const context = yield* Layer.build(
          agentHandlers.pipe(
            Layer.provideMerge(Agents.layer),
            Layer.provide(
              config({
                agents: {
                  keyFile: join(dir, "key"),
                  wake: [],
                  deploys: {
                    tower: { agent: "tower", projects: ["fleet"] },
                    mbp: { agent: "mbp", projects: ["fleet"] },
                  },
                },
              }),
            ),
            Layer.provide(Layer.succeed(SqlClient.SqlClient)(sql)),
            Layer.provide(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
                {} as ChildProcessSpawner.ChildProcessSpawner["Service"],
              ),
            ),
          ),
        );

        const client = yield* RpcTest.makeClient(AgentRpcs).pipe(Effect.provide(context));
        const agents = Context.get(context, Agents.Agents);
        const states = Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, sql));

        const connect = (payload: Work) =>
          client.work(payload).pipe(Stream.runDrain, Effect.forkScoped);

        const tower = yield* connect(sent({ name: "tower", deploys: "tower", system: system(1) }));
        yield* Queue.take(written);
        expect(yield* states).toEqual([
          { host: "tower", agent: "tower", system: system(1), reportedAt: expect.any(Number) },
        ]);

        // Its token proves only its name, and the config gives tower to the agent named tower: the next
        // write is tower's own reconnect, which the intruder's connect went before.
        yield* connect(sent({ name: "intruder", deploys: "tower", system: system(9) }));
        yield* Fiber.interrupt(tower);
        const again = yield* connect(sent({ name: "tower", deploys: "tower", system: system(2) }));
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([system(2)]);

        // Between connects the agent says again what its host runs, as after a switch by other means; another
        // agent's word changes nothing, so the next write is tower's.
        const as = (name: string) => ({ token: agentToken("key", name), name });
        yield* client.system({ ...as("intruder"), system: system(8) });
        yield* client.system({ ...as("tower"), system: system(3) });
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([system(3)]);

        // An agent from before this change sends no system: it still connects, and its host's row says unknown.
        yield* Fiber.interrupt(again);
        const older = sent({ name: "tower", deploys: "tower" });
        expect(older.system).toBeNull();
        yield* connect(older);
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([null]);

        const now = Date.now();

        expect(
          Hosts.view(
            { tower: { agent: "tower" }, mbp: { agent: "mbp" } },
            yield* states,
            agents.usage(),
          ).map((h) => Cli.hostRow(h, now)),
        ).toEqual([
          ["mbp", "mbp", "away", "never reported", "", "", "", ""],
          ["tower", "tower", "connected", "unknown", "", "reported 0s ago", "", ""],
        ]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it("show what a host runs and boots, and no report from an agent the config no longer names", () => {
    const now = 10 * 60_000;
    const report = { host: "tower", agent: "tower", reportedAt: now - 60_000 };
    const at = { name: "tower", connected: false, leftAt: now - 120_000 };

    expect(
      Hosts.view(
        { tower: { agent: "tower" } },
        [{ ...report, system: { running: system(1).running, profile: system(2).running } }],
        [at],
      ).map((h) => Cli.hostRow(h, now)),
    ).toEqual([
      [
        "tower",
        "tower",
        "away 2m",
        system(1).running,
        `boots ${system(2).running}`,
        "reported 1m ago",
        "",
        "",
      ],
    ]);
    expect(
      Hosts.view({ tower: { agent: "tower-2" } }, [{ ...report, system: system(1) }], [at])[0]!
        .reportedAt,
    ).toBeNull();
  });

  it("show the last switch the host's reconciler started", () => {
    const now = 10 * 60_000;

    const trial = {
      host: "tower",
      kind: "trial" as const,
      system: system(2).running,
      generation: 7,
      run: "fleet-12",
      step: "drill-tower",
      startedAt: now - 180_000,
    };

    const row = (apply: Omit<Hosts.Switch, "id" | "result">) =>
      Cli.hostRow(
        Hosts.view(
          { tower: { agent: "tower" } },
          [],
          [],
          new Map([["tower", [{ ...apply, id: 1, result: null }]]]),
        )[0]!,
        now,
      ).at(-1);

    expect(row({ ...trial, status: "applying", reason: "", endedAt: null })).toBe(
      "trial fleet-12 drill-tower applying for 3m",
    );
    expect(
      row({
        ...trial,
        status: "failed",
        reason: "sshd.service isn't active",
        endedAt: now - 60_000,
      }),
    ).toBe("trial fleet-12 drill-tower failed 1m ago");
  });

  it("are read through the host's links, and are none where a link is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    writeFileSync(join(dir, "system-1"), "");
    writeFileSync(join(dir, "system-2"), "");
    symlinkSync(join(dir, "system-1"), join(dir, "current-system"));
    symlinkSync(join(dir, "system-2"), join(dir, "profile"));

    expect(Agent.hostSystem(join(dir, "current-system"), join(dir, "profile"))).toEqual({
      running: join(dir, "system-1"),
      profile: join(dir, "system-2"),
    });
    expect(Agent.hostSystem(join(dir, "missing"), join(dir, "profile"))).toBeNull();
  });
});

const probes = { units: [], urls: [], withinMs: 1000 };
const sys = (run: number) => `/nix/store/${String(run % 10).repeat(32)}-nixos-system-tower`;

const passed = (system: string): JobResult => ({
  _tag: "Passed",
  value: { value: { host: "tower", current: system } },
  outputs: {},
  key: null,
});

const failed: JobResult = {
  _tag: "Failed",
  error: { value: { host: "tower", current: sys(0) } },
  tag: "DeployFailed",
  message: "sshd.service isn't active; tower went back",
  key: null,
  outputs: {},
};

/** An Apply job the host's agent was asked for: the test places it, ends it, or sees it withdrawn. */
interface Asked {
  readonly spec: ApplyJob;
  readonly place: Effect.Effect<void>;
  readonly end: (result: JobResult) => Effect.Effect<void>;
  readonly withdrawn: Deferred.Deferred<void>;
}

/**
 * The real reconcilers on a fresh database, over an agent the test drives: each Apply job waits in `asked`
 * until the test places it, as an agent that is away leaves it, and ends as the test says.
 */
const reconcilers = (wait: (died: number) => number = Hosts.backoff) =>
  Effect.gen(function* () {
    const db = new DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    const sql = yield* clientOf(db);
    yield* Migrator.make({})({
      loader: Migrator.fromRecord(migrations),
      table: "calder_migrations",
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    const asked = yield* Queue.unbounded<Asked>();
    let jobs = 0;

    const hosts = yield* Hosts.make(
      {
        run: (spec, options) =>
          Effect.gen(function* () {
            const id = `job-${++jobs}`;
            const done = Deferred.makeUnsafe<JobResult>();
            const withdrawn = Deferred.makeUnsafe<void>();
            let placed = false;

            yield* Queue.offer(asked, {
              spec,
              place: options
                .onPlacing(id)
                .pipe(Effect.andThen(Effect.sync(() => void (placed = true)))),
              end: (result) => Deferred.succeed(done, result).pipe(Effect.asVoid),
              withdrawn,
            });

            const result = yield* Effect.raceFirst(
              Deferred.await(done),
              options.withdraw.pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    placed
                      ? Effect.never
                      : Deferred.succeed(withdrawn, undefined).pipe(
                          Effect.as<JobResult>({ _tag: "Lost", message: "withdrawn" }),
                        ),
                  ),
                ),
              ),
            );

            return { result, id };
          }),
        adopted: () => [],
        reattach: () => Effect.die(new Error("nothing to adopt")),
        forget: () => Effect.void,
        deploying: () => [],
        log: () => () => Effect.void,
      },
      wait,
    ).pipe(
      Effect.provideService(Scope.Scope, yield* Scope.Scope),
      Effect.provideService(SqlClient.SqlClient, sql),
    );

    const promote = (run: number, overrides: Partial<Hosts.Promotion> = {}) =>
      hosts.promote({
        host: "tower",
        system: sys(run),
        probes,
        project: "fleet",
        run: { id: `fleet-${run}`, number: run, revision: "r" },
        step: "deploy-tower",
        stale: Effect.undefined,
        pin: Effect.undefined,
        stop: Effect.never,
        ...overrides,
      });

    const generation = (run: number) =>
      Effect.flatMap(promote(run), (promoted) =>
        promoted._tag === "Promoted"
          ? Effect.succeed(promoted.generation)
          : Effect.die(new Error(`fleet-${run} wasn't promoted: ${promoted._tag}`)),
      );

    /** A `Deploy.host` step's wait for `generation`, which `stop` ends as its run's cancel would. */
    const waitFor = (generation: number, stop: Effect.Effect<void> = Effect.never) =>
      hosts
        .applied({
          host: "tower",
          generation,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop,
        })
        .pipe(Effect.forkChild);

    return { hosts, sql, asked, promote, generation, waitFor };
  });

describe("host promotions", () => {
  it.live("draw each generation above every fence the host's leases drew", () =>
    Effect.gen(function* () {
      const { sql, generation } = yield* reconcilers();
      // A fence ahead of the clock, as many draws within a millisecond or a clock that ran ahead leave it:
      // the host's fence file holds it, and refuses anything older.
      const fence = Date.now() + 86_400_000;
      yield* sql`insert into counters (name, value) values ('fence:host:tower', ${fence})`;

      const first = yield* generation(1);
      const second = yield* generation(2);

      expect(first).toBeGreaterThan(fence);
      expect(second).toBeGreaterThan(first);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "refuse a run older than the newest that promoted the same step, and give a step its own again",
    () =>
      Effect.gen(function* () {
        const { promote, generation } = yield* reconcilers();
        let pins = 0;
        const pin = Effect.sync(() => void pins++);

        const newer = yield* generation(5);
        expect(yield* promote(4, { pin })).toEqual({ _tag: "Replaced", by: 5 });
        // After a restart the step asks again: the same generation, without pinning again.
        expect(yield* promote(5, { pin })).toEqual({
          _tag: "Promoted",
          generation: newer,
          fresh: false,
        });
        // Another step of an older run, such as another project's, is no rival.
        expect((yield* promote(3, { step: "deploy-tower-2", pin }))._tag).toBe("Promoted");
        expect(pins).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "promote nothing for a run whose branch moved on, or whose pin failed, or that stopped",
    () =>
      Effect.gen(function* () {
        const { sql, asked, promote } = yield* reconcilers();
        let pins = 0;
        const pin = Effect.sync(() => void pins++);

        expect(
          yield* promote(1, { stale: Effect.succeed("main moved on to 666666666666"), pin }),
        ).toEqual({ _tag: "Stale", reason: "main moved on to 666666666666" });
        expect(
          yield* promote(2, { pin: Effect.succeed("the binary cache doesn't serve it") }),
        ).toEqual({ _tag: "Unpinned", reason: "the binary cache doesn't serve it" });
        expect(yield* promote(3, { pin: Effect.never, stop: Effect.void })).toEqual({
          _tag: "Stopped",
        });
        expect(pins).toBe(0);
        expect(yield* sql`select * from host_generations`).toEqual([]);
        expect(yield* Queue.size(asked)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a wait with its generation's result once it applied or failed", () =>
    Effect.gen(function* () {
      const { asked, generation, waitFor } = yield* reconcilers();

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);
      const apply = yield* Queue.take(asked);
      expect(apply.spec).toEqual({
        _tag: "Apply",
        host: "tower",
        fence: first,
        system: sys(1),
        probes,
        trial: null,
      });
      yield* apply.place;
      yield* apply.end(passed(sys(1)));
      expect(yield* Fiber.join(waiting)).toEqual(passed(sys(1)));

      const second = yield* generation(2);
      const failing = yield* waitFor(second);
      const next = yield* Queue.take(asked);
      yield* next.place;
      yield* next.end(failed);
      expect(yield* Fiber.join(failing)).toEqual(failed);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "end a wait whose switch hasn't started once a newer generation was promoted, and only then",
    () =>
      Effect.gen(function* () {
        const { asked, generation, waitFor } = yield* reconcilers();

        // tower's agent is away: the first generation's apply waits for it.
        const first = yield* generation(1);
        const older = yield* waitFor(first);
        const away = yield* Queue.take(asked);
        const second = yield* generation(2);

        expect(yield* Fiber.join(older)).toEqual({
          _tag: "Skipped",
          reason: "#2 promoted a newer generation of tower",
        });
        // The apply nobody took gave way: the host switches once, to the newest.
        yield* Deferred.await(away.withdrawn);
        const newest = yield* Queue.take(asked);
        expect(newest.spec.fence).toBe(second);

        // One whose switch started is waited for, whatever comes after.
        const running = yield* waitFor(second);
        yield* newest.place;
        yield* generation(3);
        yield* Effect.sleep("50 millis");
        expect(running.pollUnsafe()).toBeUndefined();
        expect(yield* Queue.size(asked)).toBe(0);
        yield* newest.end(passed(sys(2)));
        expect(yield* Fiber.join(running)).toEqual(passed(sys(2)));
        expect((yield* Queue.take(asked)).spec.system).toBe(sys(3));
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("apply a cancelled run's promotion, which the run's step no longer waits for", () =>
    Effect.gen(function* () {
      const { asked, generation, waitFor } = yield* reconcilers();

      const first = yield* generation(1);
      const cancelled = yield* waitFor(first, Effect.void);
      expect(yield* Fiber.join(cancelled)).toBeNull();

      const apply = yield* Queue.take(asked);
      expect(apply.spec.fence).toBe(first);
      yield* apply.place;
      yield* apply.end(passed(sys(1)));
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "apply a generation again once its died attempt's backoff passed, and a failed one never",
    () =>
      Effect.gen(function* () {
        const { asked, generation, waitFor } = yield* reconcilers(() => 100);

        const first = yield* generation(1);
        const waiting = yield* waitFor(first);
        const lost = yield* Queue.take(asked);
        yield* lost.place;
        yield* lost.end({ _tag: "Lost", message: "the agent lost the worker" });

        const again = yield* Queue.take(asked);
        expect(again.spec.fence).toBe(first);
        yield* again.place;
        yield* again.end(failed);
        expect(yield* Fiber.join(waiting)).toEqual(failed);

        yield* Effect.sleep("300 millis");
        expect(yield* Queue.size(asked)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "apply the host's generation again once a trial ended, without drawing a fence for it",
    () =>
      Effect.gen(function* () {
        const { hosts, sql, asked, generation } = yield* reconcilers();

        const first = yield* generation(1);
        const apply = yield* Queue.take(asked);
        yield* apply.place;
        yield* apply.end(passed(sys(1)));

        const drill = yield* hosts
          .trial({
            host: "tower",
            system: sys(9),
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

        const trial = yield* Queue.take(asked);
        expect(trial.spec).toMatchObject({ fence: first, trial: { run: "fleet-2" } });
        yield* trial.place;
        yield* trial.end(passed(sys(9)));
        expect(yield* Fiber.join(drill)).toEqual(passed(sys(9)));

        const back = yield* Queue.take(asked);
        expect(back.spec).toMatchObject({ fence: first, system: sys(1), trial: null });
        expect(
          yield* sql<{ value: number }>`select value from counters where name = 'fence:host:tower'`,
        ).toEqual([{ value: first }]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("give a retried step a new generation", () =>
    Effect.gen(function* () {
      const { sql, generation } = yield* reconcilers();

      const first = yield* generation(1);
      yield* Hosts.retire("fleet-1", ["deploy-tower"]).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );

      expect(yield* generation(1)).toBeGreaterThan(first);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
});

describe("a host's drift", () => {
  const want: Hosts.Desired = {
    host: "tower",
    generation: 7,
    system: sys(1),
    probes,
    run: "fleet-1",
    number: 1,
    step: "deploy-tower",
    at: 1_000,
  };

  const apply = (status: Hosts.Switch["status"], current: string | null, endedAt: number) => ({
    id: 1,
    kind: "apply" as const,
    generation: 7,
    system: sys(1),
    status,
    reason: "",
    run: "fleet-1",
    step: "deploy-tower",
    result:
      current === null
        ? null
        : ({ _tag: "Passed", value: { value: { current } }, outputs: {}, key: null } as const),
    startedAt: endedAt - 100,
    endedAt,
  });

  const report = (running: string, reportedAt: number): Hosts.Report => ({
    host: "tower",
    agent: "tower",
    system: { running, profile: running },
    reportedAt,
  });

  it("is none once the generation applied, whatever an older report said", () => {
    // An agent that reports only on connecting, as one older than its controller does.
    expect(Hosts.driftSince(want, [apply("applied", sys(1), 5_000)], report(sys(0), 2_000))).toBe(
      null,
    );
  });

  it("ignores a report taken while a switch ran, as a drill's", () => {
    const trial = { ...apply("applying", null, 0), id: 2, kind: "trial" as const, endedAt: null };

    expect(
      Hosts.driftSince(want, [trial, apply("applied", sys(1), 5_000)], report(sys(9), 6_000)),
    ).toBe(null);
  });

  it("starts at the promotion while the host hasn't applied it", () => {
    expect(Hosts.driftSince(want, [], report(sys(0), 2_000))).toBe(1_000);
  });

  it("starts at the apply when a newer report says the host runs something else since", () => {
    expect(Hosts.driftSince(want, [apply("applied", sys(1), 5_000)], report(sys(0), 9_000))).toBe(
      5_000,
    );
  });
});
