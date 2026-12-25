import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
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
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import * as Cli from "#/Cli.ts";
import * as Agents from "#/controller/Agents.ts";
import { migrations } from "#/controller/Db.ts";
import { hostGauges } from "#/controller/Health.ts";
import * as Hosts from "#/controller/Hosts.ts";
import { agentLost } from "#/controller/Jobs.ts";
import * as Live from "#/controller/Live.ts";
import * as StepLog from "#/controller/StepLog.ts";
import type { Telemetry } from "#/controller/Telemetry.ts";
import { agentHandlers } from "#/controller/Remote.ts";
import { agentToken } from "#/Keys.ts";
import { AgentRpcs, type ApplyJob, type JobResult, realiseWithin } from "#/Protocol.ts";
import * as Deploy from "#/worker/Deploy.ts";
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

/** The controller's agent routes and Agents layer, on a migrated database that says each time a host's state is written. */
const agentRoutes = Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "calder-hosts-"));
  writeFileSync(join(dir, "key"), "key");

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

  return {
    client,
    agents: Context.get(context, Agents.Agents),
    /** Waits for the next write of a host's state. */
    written: Queue.take(written),
    states: Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    connect: (payload: Work) => client.work(payload).pipe(Stream.runDrain, Effect.forkScoped),
    as: (name: string) => ({ token: agentToken("key", name), name }),
  };
});

describe("host states", () => {
  it.live(
    "come from the deploying agent's connect, say unknown for an older agent, and ignore another agent's claim",
    () =>
      Effect.gen(function* () {
        const { client, agents, written, states, connect, as } = yield* agentRoutes;

        const tower = yield* connect(sent({ name: "tower", deploys: "tower", system: system(1) }));
        yield* written;
        expect(yield* states).toEqual([
          {
            host: "tower",
            agent: "tower",
            system: system(1),
            reportedAt: expect.any(Number),
            desiredAt: null,
          },
        ]);

        // Its token proves only its name, and the config gives tower to the agent named tower: the next
        // write is tower's own reconnect, which the intruder's connect went before.
        yield* connect(sent({ name: "intruder", deploys: "tower", system: system(9) }));
        yield* Fiber.interrupt(tower);
        const again = yield* connect(sent({ name: "tower", deploys: "tower", system: system(2) }));
        yield* written;
        expect((yield* states).map((s) => s.system)).toEqual([system(2)]);

        // Between connects the agent says again what its host runs, as after a switch by other means; another
        // agent's word changes nothing, so the next write is tower's.
        yield* client.system({ ...as("intruder"), system: system(8) });
        yield* client.system({ ...as("tower"), system: system(3) });
        yield* written;
        expect((yield* states).map((s) => s.system)).toEqual([system(3)]);

        // An agent from before this change sends no system: it still connects, and its host's row says unknown.
        yield* Fiber.interrupt(again);
        const older = sent({ name: "tower", deploys: "tower" });
        expect(older.system).toBeNull();
        yield* connect(older);
        yield* written;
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

    const report = {
      host: "tower",
      agent: "tower",
      reportedAt: now - 60_000,
      desiredAt: null,
    };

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
      job: "job-1",
      records: true,
      driftBefore: null,
      driftFor: null,
      agentWent: false,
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

  it("are read through the host's links after its record of switches, and are none where a link is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    const state = join(dir, "deploys");
    mkdirSync(state);
    writeFileSync(join(dir, "system-1"), "");
    writeFileSync(join(dir, "system-2"), "");
    symlinkSync(join(dir, "system-1"), join(dir, "current-system"));
    symlinkSync(join(dir, "system-2"), join(dir, "profile"));
    const links = Deploy.linksAt(join(dir, "current-system"), join(dir, "profile"));
    const host = { running: join(dir, "system-1"), profile: join(dir, "system-2") };

    expect(Deploy.reading({ ...links, state })).toEqual({ ...host, pending: false, settled: [] });
    writeFileSync(join(state, "settled"), "job-1\n");
    writeFileSync(join(state, "pending"), `${host.running}\n${host.profile}\njob-0`);
    expect(Deploy.reading({ ...links, state })).toMatchObject({ pending: true });
    writeFileSync(join(state, "pending"), `${host.running}\n${host.profile}\njob-1`);
    expect(Deploy.reading({ ...links, state })).toMatchObject({ pending: false });
    appendFileSync(join(state, "settled"), "job-2\n");
    expect(Deploy.reading({ ...links, state })).toMatchObject({
      pending: false,
      settled: ["job-1", "job-2"],
    });
    writeFileSync(join(state, "pending"), `${host.running}\n${host.profile}\njob-3`);
    expect(
      Deploy.reading({ ...Deploy.linksAt(join(dir, "missing"), join(dir, "profile")), state }),
    ).toBeNull();

    const ending = () => {
      rmSync(join(state, "pending"));
      appendFileSync(join(state, "settled"), "job-3\n");

      return links.running();
    };

    expect(Deploy.reading({ ...links, running: ending, state })).toEqual({
      ...host,
      pending: true,
      settled: ["job-1", "job-2"],
    });
  });

  it("name the last jobs that ended, however many did", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    const state = join(dir, "deploys");
    mkdirSync(state);
    writeFileSync(join(dir, "system"), "");
    symlinkSync(join(dir, "system"), join(dir, "current-system"));
    const links = Deploy.linksAt(join(dir, "current-system"), join(dir, "current-system"));
    const jobs = Array.from({ length: 300 }, (_, i) => `job-${i}`);
    writeFileSync(join(state, "settled"), jobs.map((job) => `${job}\n`).join(""));

    expect(Deploy.reading({ ...links, state })?.settled).toEqual(jobs.slice(-16));
  });

  it("take a record a worker from before named no job in as ended, so a repair by hand shows", () => {
    // A rollback that failed under a worker from before #253 left its two-line record, and no worker since
    // ran a switch (V22's legacy_rollback_upgrade): the agent stopped that worker before it reads the host.
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    const state = join(dir, "deploys");
    mkdirSync(state);
    writeFileSync(join(dir, "system"), "");
    symlinkSync(join(dir, "system"), join(dir, "current-system"));
    const links = Deploy.linksAt(join(dir, "current-system"), join(dir, "current-system"));

    for (const record of [`${links.running()}\n${links.profile()}`, `${links.running()}\n`, ""]) {
      writeFileSync(join(state, "pending"), record);
      expect(Deploy.reading({ ...links, state })).toMatchObject({ pending: false, settled: [] });
    }
  });

  it("know a switch whose record a failed rollback left as ended, however many jobs ended after it", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    const state = join(dir, "deploys");
    mkdirSync(state);
    writeFileSync(join(dir, "system"), "");
    symlinkSync(join(dir, "system"), join(dir, "current-system"));
    const links = Deploy.linksAt(join(dir, "current-system"), join(dir, "current-system"));
    writeFileSync(join(state, "pending"), `${links.running()}\n${links.profile()}\njob-0`);

    // Trials whose workers died before they switched, each after the rollback (CodeRabbit 21384).
    const jobs = Array.from({ length: 17 }, (_, i) => `job-${i}`);
    writeFileSync(join(state, "settled"), jobs.map((job) => `${job}\n`).join(""));

    expect(Deploy.reading({ ...links, state })?.pending).toBe(false);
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

/** A Deployed as the controller reads a worker's back, which `driftSince` takes as what the host runs. */
const deployed = (current: string): JobResult => ({
  _tag: "Passed",
  value: {
    $calder: "@calder-ci/core/Deployed",
    value: {
      _tag: "Deployed",
      host: "tower",
      previous: "",
      current,
      healthy: true,
      failedUnits: [],
    },
  },
  outputs: {},
  key: null,
});

/** tower's gauges as Health exports them, from the reconcilers' database. */
const towerGauges = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const read = <A>(e: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      Effect.provideService(e, SqlClient.SqlClient, sql);

    return hostGauges(
      { tower: { agent: "tower" } },
      yield* read(Hosts.desired),
      new Map([["tower", yield* read(Hosts.switches("tower"))]]),
      [],
      Date.now(),
    )[0]!;
  });

const timedOut: JobResult = {
  _tag: "Failed",
  error: null,
  tag: "TimedOut",
  message: "timed out after 6h 30m",
  key: null,
  outputs: {},
};

const failed: JobResult = {
  _tag: "Failed",
  error: { value: { host: "tower", current: sys(0) } },
  tag: "DeployFailed",
  message: "sshd.service isn't active; tower went back",
  key: null,
  outputs: {},
};

interface Asked {
  readonly spec: ApplyJob;
  readonly place: Effect.Effect<void>;
  /** Places it on an agent from before the host's record of switches, whose worker writes none. */
  readonly placeOnOlder: Effect.Effect<void>;
  readonly end: (result: JobResult) => Effect.Effect<void>;
  /** Fails the controller's own work for the job, as a journal that can't be written does. */
  readonly fail: Effect.Effect<void>;
  readonly withdrawn: Deferred.Deferred<void>;
}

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
    /** The systems the host's pin was set to, in order (Cache `pin`). */
    const pinned: Array<string> = [];
    /** The adopted jobs the reconcilers let go of (Jobs `abandon`). */
    const abandoned: Array<string> = [];
    /** Where the steps' logs go: nowhere until a test says. */
    let log: Hosts.World["log"] = () => () => Effect.void;

    const world = (
      adopted: ReadonlyArray<{ readonly id: string; readonly spec: ApplyJob }> = [],
      reattach: Hosts.World["reattach"] = () => Effect.die(new Error("nothing to adopt")),
    ): Hosts.World => ({
      run: (spec, options) =>
        Effect.gen(function* () {
          const id = `job-${++jobs}`;
          const done = Deferred.makeUnsafe<JobResult>();
          const broken = Deferred.makeUnsafe<void>();
          const withdrawn = Deferred.makeUnsafe<void>();
          let placed = false;

          yield* Queue.offer(asked, {
            spec,
            place: options
              .onPlacing(id, true)
              .pipe(Effect.andThen(Effect.sync(() => void (placed = true)))),
            placeOnOlder: options
              .onPlacing(id, false)
              .pipe(Effect.andThen(Effect.sync(() => void (placed = true)))),
            end: (result) => Deferred.succeed(done, result).pipe(Effect.asVoid),
            fail: Deferred.succeed(broken, undefined).pipe(Effect.asVoid),
            withdrawn,
          });

          const result = yield* Effect.raceFirst(
            Effect.raceFirst(
              Deferred.await(done),
              Deferred.await(broken).pipe(
                Effect.andThen(Effect.die(new Error("ENOSPC: no space left on device"))),
              ),
            ),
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
      adopted: () => adopted,
      reattach,
      forget: () => Effect.void,
      abandon: (id) => Effect.sync(() => void abandoned.push(id)),
      pin: (_host, system) => Effect.sync(() => void pinned.push(system)),
      deploying: () => [],
      log: (run, step) => log(run, step),
      agentOf: () => "tower",
    });

    let scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Effect.suspend(() => Scope.close(scope, Exit.void)));

    const started = (w: Hosts.World) =>
      Hosts.make(w, wait).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(SqlClient.SqlClient, sql),
      );

    let hosts = yield* started(world());

    /** A restart: the controller's memory goes, its database stays, and it adopts `adopted`. */
    const restart = (...args: Parameters<typeof world>) =>
      Effect.gen(function* () {
        yield* Scope.close(scope, Exit.void);
        scope = yield* Scope.make();
        hosts = yield* started(world(...args));

        return hosts;
      });

    const promote = (run: number, overrides: Partial<Hosts.Promotion> = {}) =>
      Effect.suspend(() =>
        hosts.promote({
          host: "tower",
          system: sys(run),
          probes,
          project: "fleet",
          run: { id: `fleet-${run}`, number: run, revision: "r" },
          step: "deploy-tower",
          stale: Effect.undefined,
          pin: () => Effect.undefined,
          stop: Effect.never,
          ...overrides,
        }),
      );

    const generation = (run: number) =>
      Effect.flatMap(promote(run), (promoted) =>
        promoted._tag === "Promoted"
          ? Effect.succeed(promoted.generation)
          : Effect.die(new Error(`fleet-${run} wasn't promoted: ${promoted._tag}`)),
      );

    const waitFor = (generation: number, stop: Effect.Effect<void> = Effect.never) =>
      Effect.suspend(() =>
        hosts.applied({
          host: "tower",
          generation,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop,
        }),
      ).pipe(Effect.forkChild);

    return {
      get hosts() {
        return hosts;
      },
      sql,
      asked,
      pinned,
      abandoned,
      restart,
      promote,
      generation,
      waitFor,
      logTo: (to: Hosts.World["log"]) => {
        log = to;
      },
    };
  });

describe("host promotions", () => {
  it.live("draw each generation above every fence the host's leases drew", () =>
    Effect.gen(function* () {
      const { sql, generation } = yield* reconcilers();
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

        const pin = () =>
          Effect.sync(() => {
            pins++;

            return undefined;
          });

        const newer = yield* generation(5);
        expect(yield* promote(4, { pin })).toEqual({
          _tag: "Skipped",
          reason: "#5 promoted deploy-tower of tower since, so this older run doesn't deploy",
        });
        expect(yield* promote(5, { pin })).toEqual({ _tag: "Promoted", generation: newer });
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

        const pin = () =>
          Effect.sync(() => {
            pins++;

            return undefined;
          });

        expect(
          yield* promote(1, { stale: Effect.succeed("main moved on to 666666666666"), pin }),
        ).toEqual({ _tag: "Skipped", reason: "main moved on to 666666666666" });
        expect(
          yield* promote(2, { pin: () => Effect.succeed("the binary cache doesn't serve it") }),
        ).toEqual({ _tag: "Unpinned", reason: "the binary cache doesn't serve it" });
        expect(yield* promote(3, { pin: () => Effect.never, stop: Effect.void })).toEqual({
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

  it.live("record whether the agent that took a switch writes the host's record", () =>
    Effect.gen(function* () {
      const { sql, asked, generation, waitFor } = yield* reconcilers();

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);
      const apply = yield* Queue.take(asked);
      yield* apply.placeOnOlder;
      yield* apply.end(passed(sys(1)));
      yield* Fiber.join(waiting);

      yield* generation(2);
      yield* (yield* Queue.take(asked)).place;
      expect(yield* sql`select records from host_applies order by id`).toEqual([
        { records: 0 },
        { records: 1 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "end a wait whose switch hasn't started once a newer generation was promoted, and only then",
    () =>
      Effect.gen(function* () {
        const { asked, generation, waitFor } = yield* reconcilers();

        const first = yield* generation(1);
        const older = yield* waitFor(first);
        const away = yield* Queue.take(asked);
        const second = yield* generation(2);

        expect(yield* Fiber.join(older)).toEqual({
          _tag: "Skipped",
          reason: "#2 promoted a newer generation of tower",
        });
        yield* Deferred.await(away.withdrawn);
        const newest = yield* Queue.take(asked);
        expect(newest.spec.fence).toBe(second);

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

  it.live(
    "promote nothing once the branch moved on while the cache pinned, and pin the host's newest again",
    () =>
      Effect.gen(function* () {
        const { sql, promote, generation } = yield* reconcilers();
        yield* generation(1);
        const pinned: Array<string> = [];
        let asked = 0;

        expect(
          yield* promote(2, {
            pin: (system) => Effect.sync(() => void pinned.push(system)),
            // Current before the pin, moved on after it.
            stale: Effect.sync(() => (asked++ === 0 ? undefined : "main moved on to 666666666666")),
          }),
        ).toEqual({ _tag: "Skipped", reason: "main moved on to 666666666666" });
        expect(pinned).toEqual([sys(2), sys(1)]);
        expect(
          yield* sql<{ run_id: string }>`select run_id from host_generations order by generation`,
        ).toEqual([{ run_id: "fleet-1" }]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("promote nothing when a newer deploy began just before the promotion is recorded", () =>
    Effect.gen(function* () {
      const { sql, promote, generation } = yield* reconcilers();
      yield* generation(1);
      const pinned: Array<string> = [];

      expect(
        yield* promote(2, {
          pin: (system) => Effect.sync(() => void pinned.push(system)),
          begin: Effect.succeed("#3 began to deploy"),
        }),
      ).toEqual({ _tag: "Skipped", reason: "#3 began to deploy" });
      expect(pinned).toEqual([sys(2), sys(1)]);
      expect(yield* sql`select run_id from host_generations`).toEqual([{ run_id: "fleet-1" }]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "promote nothing for a run cancelled while its branch is checked again, and pin the host's newest again",
    () =>
      Effect.gen(function* () {
        const { sql, promote, generation } = yield* reconcilers();
        yield* generation(1);
        const pinned: Array<string> = [];
        const cancelled = Deferred.makeUnsafe<void>();
        let asked = 0;

        expect(
          yield* promote(2, {
            pin: (system) => Effect.sync(() => void pinned.push(system)),
            // Gitea answers at once before the pin; after it, the run is cancelled while Gitea is slow.
            stale: Effect.suspend(() =>
              asked++ === 0
                ? Effect.undefined
                : Deferred.succeed(cancelled, undefined).pipe(Effect.andThen(Effect.never)),
            ),
            stop: Deferred.await(cancelled),
          }),
        ).toEqual({ _tag: "Stopped" });
        expect(pinned).toEqual([sys(2), sys(1)]);
        expect(
          yield* sql<{ run_id: string }>`select run_id from host_generations order by generation`,
        ).toEqual([{ run_id: "fleet-1" }]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("count a branch check that fails as current, as a lease's", () =>
    Effect.gen(function* () {
      const { promote } = yield* reconcilers();

      // Gitea's client fails with a defect on an HTTP error.
      expect(
        (yield* promote(1, {
          stale: Effect.die(new Error("StatusCode: non 2xx status code (502)")),
        }))._tag,
      ).toBe("Promoted");
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("never start an older generation's apply once a newer one was promoted", () =>
    Effect.gen(function* () {
      const { asked, generation } = yield* reconcilers();

      // tower's agent comes back just as the next generation is promoted, and takes the older one's job.
      yield* generation(1);
      const older = yield* Queue.take(asked);
      yield* generation(2);

      expect(Exit.isFailure(yield* Effect.exit(older.place))).toBe(true);
      expect((yield* Queue.take(asked)).spec.system).toBe(sys(2));
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a wait with its died switch once a newer generation was promoted", () =>
    Effect.gen(function* () {
      const { asked, generation, waitFor } = yield* reconcilers(() => 60_000);

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);
      const lost = yield* Queue.take(asked);
      yield* lost.place;
      yield* lost.end({ _tag: "Lost", message: "the agent lost the worker" });
      yield* generation(2);

      expect(yield* Fiber.join(waiting)).toEqual({
        _tag: "Died",
        message: "the agent lost the worker",
      });
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end an apply died, and run it again, when the controller's work for it failed", () =>
    Effect.gen(function* () {
      const { sql, asked, generation } = yield* reconcilers(() => 0);

      yield* generation(1);
      const broken = yield* Queue.take(asked);
      yield* broken.place;
      yield* broken.fail;

      const again = yield* Queue.take(asked);
      expect(again.spec.system).toBe(sys(1));
      expect(
        yield* sql<{
          status: string;
          reason: string;
        }>`select status, reason from host_applies order by id`,
      ).toEqual([
        {
          status: "died",
          reason: expect.stringContaining("ENOSPC: no space left on device"),
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "put a host's pin back on its newest generation when the controller starts after a promotion it never recorded",
    () =>
      Effect.gen(function* () {
        const { pinned, promote, generation, restart } = yield* reconcilers();
        yield* generation(1);
        const checking = Deferred.makeUnsafe<void>();
        let asked = 0;

        // B's promotion pins and is cut off in its second branch check, as by the controller stopping.
        const cut = yield* promote(2, {
          pin: (system) => Effect.sync(() => void pinned.push(system)),
          stale: Effect.suspend(() =>
            asked++ === 0
              ? Effect.undefined
              : Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        }).pipe(Effect.forkChild);

        yield* Deferred.await(checking);
        yield* Fiber.interrupt(cut);
        expect(pinned).toEqual([sys(2)]);

        yield* restart();
        yield* Effect.sleep("50 millis");
        expect(pinned).toEqual([sys(2), sys(1)]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("put the host's pin back when a cancel beats the pin", () =>
    Effect.gen(function* () {
      const { pinned, promote, generation } = yield* reconcilers();
      yield* generation(1);
      const cancelled = Deferred.makeUnsafe<void>();

      expect(
        yield* promote(2, {
          // B's pin is under way, and may land in the cache, when the run is cancelled.
          pin: (system) =>
            system === sys(2)
              ? Deferred.succeed(cancelled, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.sync(() => void pinned.push(system)),
          stop: Deferred.await(cancelled),
        }),
      ).toEqual({ _tag: "Stopped" });
      expect(pinned).toEqual([sys(1)]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("keep a failed generation failed however many switches come after it", () =>
    Effect.gen(function* () {
      const { hosts, sql, asked, generation } = yield* reconcilers(() => 0);

      yield* generation(1);
      const apply = yield* Queue.take(asked);
      yield* apply.place;
      yield* apply.end(failed);

      // Drills on the host since, more than a host keeps of its switches.
      yield* sql`with recursive n(i) as (select 1 union all select i + 1 from n where i < 250)
        insert into host_applies (host, kind, generation, system, job, status, started_at, ended_at)
        select 'tower', 'trial', 1, ${sys(9)}, 'drill-' || i, 'failed', 4000, 4100 from n`;

      // One more trial places a job, which prunes the host's switches, and its end wakes the reconciler.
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
      yield* trial.place;
      yield* trial.end(failed);
      yield* Fiber.join(drill);
      yield* Effect.sleep("100 millis");

      expect(yield* Queue.size(asked)).toBe(0);

      const recent = yield* Hosts.switches("tower").pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );

      const want = (yield* Hosts.desired.pipe(Effect.provideService(SqlClient.SqlClient, sql)))[0]!;
      expect(Hosts.next(want, recent, Date.now())).toEqual({ _tag: "Idle" });
      expect(
        hostGauges(
          { tower: { agent: "tower" } },
          [want],
          new Map([["tower", recent]]),
          [],
          Date.now(),
        )[0]!.failed,
      ).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("count an apply that timed out as died, and apply its generation again", () =>
    Effect.gen(function* () {
      const { sql, asked, generation } = yield* reconcilers(() => 0);

      yield* generation(1);
      const hung = yield* Queue.take(asked);
      yield* hung.place;
      // Jobs' own timeout for a worker that hung, as when Darwin's activation went on without it.
      yield* hung.end({
        _tag: "Failed",
        error: null,
        tag: "TimedOut",
        message: "timed out after 1h 33m",
        key: null,
        outputs: {},
      });

      expect((yield* Queue.take(asked)).spec.system).toBe(sys(1));
      expect(yield* sql`select status from host_applies order by id`).toEqual([{ status: "died" }]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "let go of an adopted apply that never reached its agent, so its wait gives way to the newer generation",
    () =>
      Effect.gen(function* () {
        const { abandoned, generation, restart, waitFor } = yield* reconcilers();

        const first = yield* generation(1);
        yield* generation(2);

        const older = {
          _tag: "Apply",
          host: "tower",
          fence: first,
          system: sys(1),
          probes,
          trial: null,
        } as const;

        // The last controller journaled the older apply's placement and stopped before its row, so its agent
        // never heard of it: following it would end it lost.
        let followed = 0;

        yield* restart([{ id: "placed-unheard", spec: older }], () =>
          Effect.sync(() => {
            followed++;
          }).pipe(Effect.as<JobResult>({ _tag: "Lost", message: "the agent has no such worker" })),
        );

        expect(abandoned).toEqual(["placed-unheard"]);
        expect(yield* Fiber.join(yield* waitFor(first))).toEqual({
          _tag: "Skipped",
          reason: "#2 promoted a newer generation of tower",
        });
        yield* Effect.sleep("50 millis");
        expect(followed).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a wait died after three died applies, while the reconciler goes on retrying", () =>
    Effect.gen(function* () {
      const { asked, generation, waitFor } = yield* reconcilers(() => 0);

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);

      for (let attempt = 1; attempt <= 3; attempt++) {
        const apply = yield* Queue.take(asked);
        yield* apply.place;
        yield* apply.end({
          _tag: "Died",
          message: `${sys(1)} couldn't be realised from the binary cache`,
        });
      }

      expect(yield* Fiber.join(waiting)).toEqual({
        _tag: "Died",
        message: `${sys(1)} couldn't be realised from the binary cache`,
      });
      expect((yield* Queue.take(asked)).spec.fence).toBe(first);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("put the host's pin back when its promotion can't be recorded", () =>
    Effect.gen(function* () {
      const { sql, pinned, promote } = yield* reconcilers();
      const pin = (system: string) => Effect.sync(() => void pinned.push(system));
      yield* promote(1, { pin });

      yield* sql`create trigger full before insert on host_generations
        begin select raise(abort, 'database or disk is full'); end`;
      const refused = yield* Effect.exit(promote(2, { pin }));

      expect(Exit.isFailure(refused) && Cause.pretty(refused.cause)).toContain(
        "database or disk is full",
      );
      expect(pinned).toEqual([sys(1), sys(2), sys(1)]);
      expect(
        yield* sql<{ run_id: string }>`select run_id from host_generations order by generation`,
      ).toEqual([{ run_id: "fleet-1" }]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("promote nothing for a run whose cancel committed before its promotion would", () =>
    Effect.gen(function* () {
      const { sql, pinned, promote, generation } = yield* reconcilers();
      yield* generation(1);

      // The cancel's row is in, and its signal hasn't come.
      yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust,
        status, created_at, trace_id, span_id) values ('fleet-2', 'fleet', 2, '{}', 'r', 't', 'h', 1, 'trusted',
        'cancelled', 1, 't', 's')`;

      expect(
        yield* promote(2, { pin: (system) => Effect.sync(() => void pinned.push(system)) }),
      ).toEqual({ _tag: "Stopped" });
      expect(pinned).toEqual([sys(2), sys(1)]);
      expect(
        yield* sql<{ run_id: string }>`select run_id from host_generations order by generation`,
      ).toEqual([{ run_id: "fleet-1" }]);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a wait died, not failed, after three applies that timed out", () =>
    Effect.gen(function* () {
      const { asked, generation, waitFor } = yield* reconcilers(() => 0);

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);

      for (let attempt = 1; attempt <= 3; attempt++) {
        const hung = yield* Queue.take(asked);
        yield* hung.place;
        yield* hung.end({
          _tag: "Failed",
          error: null,
          tag: "TimedOut",
          message: "timed out after 6h 30m",
          key: null,
          outputs: {},
        });
      }

      expect(yield* Fiber.join(waiting)).toEqual({
        _tag: "Died",
        message: "timed out after 6h 30m",
      });
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a trial that timed out died, as a lost one", () =>
    Effect.gen(function* () {
      const { hosts, asked } = yield* reconcilers();

      const drill = yield* hosts
        .trial({
          host: "tower",
          system: sys(9),
          probes,
          run: "fleet-1",
          step: "drill-tower",
          publish: Effect.undefined,
          onEvent: () => Effect.void,
          onStart: Effect.void,
          onWaiting: () => Effect.void,
          stop: Effect.never,
        })
        .pipe(Effect.forkChild);

      const hung = yield* Queue.take(asked);
      yield* hung.place;
      yield* hung.end({
        _tag: "Failed",
        error: null,
        tag: "TimedOut",
        message: "timed out after 6h 30m",
        key: null,
        outputs: {},
      });

      expect(yield* Fiber.join(drill)).toEqual({ _tag: "Died", message: "timed out after 6h 30m" });
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("end a wait at its generation's third death, though a fourth attempt started since", () =>
    Effect.gen(function* () {
      const { sql, generation, waitFor } = yield* reconcilers(() => 60_000);

      // As a restart finds them: three attempts died, and the reconciler's fourth runs.
      const first = yield* generation(1);
      yield* sql`delete from host_applies`;

      for (const [i, status] of ["died", "died", "died", "applying"].entries())
        yield* sql`insert into host_applies (host, kind, generation, system, job, run_id, step, status, reason,
          started_at, ended_at) values ('tower', 'apply', ${first}, ${sys(1)}, ${`job-${i}`}, 'fleet-1',
          'deploy-tower', ${status}, ${`attempt ${i + 1} died`}, ${i}, ${status === "applying" ? null : i})`;

      expect(yield* Fiber.join(yield* waitFor(first))).toEqual({
        _tag: "Died",
        message: "attempt 3 died",
      });
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it("let an apply outlast every bound its worker keeps itself, so the controller stops only a hung one", () => {
    // Realising the system and the one to go back to, the switch and the switch back, each as long as the
    // switch command's own deadline in calder-switch on NixOS and on Darwin, and the probes after each.
    const spec = {
      _tag: "Apply",
      host: "tower",
      fence: 1,
      system: sys(1),
      probes,
      trial: null,
    } as const;

    const deadlines = ["switch.nix", "darwin-switch.nix"].map((file) => {
      const text = readFileSync(new URL(`../../../nix/modules/${file}`, import.meta.url), "utf8");

      return Number(/deadline=\$\(\(SECONDS \+ (\d+)\)\)/.exec(text)![1]) * 1000;
    });

    expect(deadlines).toEqual([7_200_000, 7_200_000]);
    expect(Hosts.applyTimeout(spec)).toBeGreaterThan(
      2 * (Duration.toMillis(realiseWithin) + Math.max(...deadlines) + probes.withinMs),
    );
  });

  it.live(
    "record how an apply ended once SQLite takes the write again, and end the wait for it",
    () => {
      const refused = Deferred.makeUnsafe<void>();

      return Effect.gen(function* () {
        const { sql, asked, generation, waitFor } = yield* reconcilers(() => 0);
        const first = yield* generation(1);
        const waiting = yield* waitFor(first);
        const apply = yield* Queue.take(asked);
        yield* apply.place;

        // For a while SQLite refuses to record how the switch ended, as on a full disk.
        yield* sql`create trigger full before update of status on host_applies
        begin select raise(abort, 'database or disk is full'); end`;
        yield* apply.end(passed(sys(1)));
        yield* Deferred.await(refused);
        yield* sql`drop trigger full`;

        expect(yield* Fiber.join(waiting)).toEqual(passed(sys(1)));
        expect(yield* sql`select status from host_applies`).toEqual([{ status: "applied" }]);
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              if (
                String([message].flat()[0]).startsWith("recording how a host's switch ended failed")
              )
                Deferred.doneUnsafe(refused, Exit.void);
            }),
          ]),
        ),
        Effect.scoped,
        Effect.provide(Reactivity.layer),
      );
    },
  );

  it.live("keep a step's live log finished while its generation's apply runs on", () =>
    Effect.gen(function* () {
      const live = yield* Live.Live;
      const told: Array<string> = [];

      const telemetry = {
        log: (line: { readonly text: string }) => Effect.sync(() => void told.push(line.text)),
      } as unknown as Telemetry["Service"];

      const { sql, asked, generation, waitFor, logTo } = yield* reconcilers(() => 0);
      logTo(Hosts.stepLog(sql, StepLog.logTo(live, telemetry)));

      for (const run of [1, 2]) {
        yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust,
          status, created_at, trace_id, span_id) values (${`fleet-${run}`}, 'fleet', ${run}, '{}', 'r', 't', 'h', 1,
          'trusted', 'running', 1, 't', 's')`;
        yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
          values (${`fleet-${run}`}, 'deploy-tower', 'deploy', 'running', '{}', 0, 's')`;
      }

      const lines = (run: string) => live.lines(run, "deploy-tower").map((line) => line.text);

      const first = yield* generation(1);
      const waiting = yield* waitFor(first);

      for (let attempt = 1; attempt <= 3; attempt++) {
        const hung = yield* Queue.take(asked);
        yield* hung.place;
        yield* hung.end(timedOut);
      }

      expect(yield* Fiber.join(waiting)).toEqual({ _tag: "Died", message: timedOut.message });
      const fourth = yield* Queue.take(asked);
      expect(lines("fleet-1")).toContain(
        `tower's reconciler applies generation ${first}, attempt 4`,
      );

      // Its step ends Died: Live finished it, as before its row says so, which the apply's next lines may
      // come between.
      live.finish("fleet-1", "deploy-tower");
      yield* fourth.place;
      yield* fourth.end(timedOut);
      yield* Queue.take(asked);

      expect(told).toContain(`tower's reconciler applies generation ${first}, attempt 5`);
      expect(lines("fleet-1")).not.toContain(
        `tower's reconciler applies generation ${first}, attempt 5`,
      );
      expect(live.running("fleet-1", "deploy-tower")).toBe(false);
      expect(
        Exit.isSuccess(
          yield* live
            .follow("fleet-1", "deploy-tower")
            .pipe(Stream.runDrain, Effect.timeout("1 second"), Effect.exit),
        ),
      ).toBe(true);

      // A step that ended where Live kept nothing of it, as a promotion that doesn't wait after a restart,
      // gets nothing live of its apply.
      yield* sql`update steps set status = 'passed' where run_id = 'fleet-2'`;
      const second = yield* generation(2);
      yield* Queue.take(asked);

      expect(told).toContain(`tower's reconciler applies generation ${second}`);
      expect(lines("fleet-2")).toEqual([]);
      expect(live.running("fleet-2")).toBe(false);
    }).pipe(Effect.provide(Live.layer), Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "keep a host's drift through daily promotions it never applies, and start it anew at one that found it on what it should run",
    () =>
      Effect.gen(function* () {
        const { sql, asked, generation, waitFor } = yield* reconcilers();
        const day = 86_400_000;
        const start = Date.now() - 10 * day;

        const gauges = towerGauges(sql);

        // A push a day for ten days while the host's agent is away, so no apply is ever placed. Each promotion
        // is moved back to its day once recorded, so the next one finds the host behind since then.
        for (let run = 1; run <= 10; run++) {
          yield* generation(run);
          yield* sql`update host_generations set created_at = ${start + (run - 1) * day}
            where run_id = ${`fleet-${run}`}`;
        }

        expect(
          yield* sql`select run_id, drift_before from host_generations order by generation`,
        ).toEqual([
          { run_id: "fleet-1", drift_before: null },
          ...Array.from({ length: 9 }, (_, i) => ({
            run_id: `fleet-${i + 2}`,
            drift_before: start,
          })),
        ]);
        expect((yield* gauges).drift).toBeGreaterThanOrEqual((10 * day) / 1000 - 60);

        // The agent comes back and applies the newest; the next promotion finds the host on what it should run.
        const newest = yield* generation(10);
        const waiting = yield* waitFor(newest);
        let ask = yield* Queue.take(asked);

        while (ask.spec.fence !== newest) ask = yield* Queue.take(asked);
        yield* ask.place;
        yield* ask.end(deployed(sys(10)));
        yield* Fiber.join(waiting);
        expect((yield* gauges).drift).toBe(0);

        yield* generation(11);
        expect(
          yield* sql`select drift_before from host_generations where run_id = 'fleet-11'`,
        ).toEqual([{ drift_before: null }]);
        expect((yield* gauges).drift).toBeLessThan(60);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "start no drift from before a promotion of the system the host runs, though a stale apply then moves it",
    () =>
      Effect.gen(function* () {
        const { sql, asked, generation, waitFor } = yield* reconcilers();

        const gauges = towerGauges(sql);

        // The host runs A, then B is promoted four days ago and its apply starts.
        const a = yield* generation(1);
        let ask = yield* Queue.take(asked);
        yield* ask.place;
        yield* ask.end(deployed(sys(1)));
        yield* Fiber.join(yield* waitFor(a));
        const b = yield* generation(2);
        yield* sql`update host_generations set created_at = ${Date.now() - 4 * 86_400_000}
          where generation = ${b}`;
        ask = yield* Queue.take(asked);
        expect(ask.spec.system).toBe(sys(2));
        yield* ask.place;
        const stale = yield* waitFor(b);

        // A rollback promotes A again while the host still runs it: none behind.
        yield* generation(11);
        expect(
          yield* sql`select drift_before from host_generations where run_id = 'fleet-11'`,
        ).toEqual([{ drift_before: null }]);
        expect((yield* gauges).drift).toBe(0);

        // B's apply ends after the rollback and leaves the host on B: behind since the rollback, not B's day.
        yield* ask.end(deployed(sys(2)));
        yield* Fiber.join(stale);
        expect((yield* gauges).drift).toBeLessThan(60);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("count an apply whose agent went apart from one that died on the host", () =>
    Effect.gen(function* () {
      const { sql, asked, generation } = yield* reconcilers(() => 0);

      const died = Effect.map(towerGauges(sql), (g) => g.died);

      yield* generation(1);
      // A laptop asleep past its agent's grace: the agent lost the worker.
      let ask = yield* Queue.take(asked);
      yield* ask.place;
      yield* ask.end(agentLost);
      // Then the cache can't serve the system.
      ask = yield* Queue.take(asked);
      yield* ask.place;
      yield* ask.end({ _tag: "Died", message: "couldn't be realised from the binary cache" });
      yield* Queue.take(asked);

      expect(yield* sql`select status, agent_went from host_applies order by id`).toEqual([
        { status: "died", agent_went: 1 },
        { status: "died", agent_went: 0 },
      ]);
      expect(yield* died).toBe(1);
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

describe("a host's next switch", () => {
  const want: Hosts.Desired = {
    host: "tower",
    generation: 7,
    system: sys(1),
    probes,
    run: "fleet-1",
    number: 1,
    step: "deploy-tower",
    at: 1_000,
    driftBefore: null,
  };

  const switched = (
    id: number,
    kind: Hosts.Switch["kind"],
    status: Hosts.Switch["status"],
    endedAt: number,
  ): Hosts.Switch => ({
    id,
    job: `job-${id}`,
    records: true,
    kind,
    generation: 7,
    system: kind === "apply" ? sys(1) : sys(9),
    status,
    reason: `${kind} ${id} ${status}`,
    run: "fleet-1",
    step: "deploy-tower",
    result: null,
    startedAt: endedAt - 100,
    endedAt,
    driftBefore: null,
    driftFor: null,
    agentWent: false,
  });

  it("waits out a died apply's backoff, counted across the trials since", () => {
    const recent = [
      switched(3, "trial", "applied", 9_000),
      switched(2, "apply", "died", 8_000),
      switched(1, "apply", "died", 5_000),
    ];

    const wait = (died: number) => died * 10_000;

    expect(Hosts.next(want, recent, 9_000, wait)).toEqual({
      _tag: "Later",
      at: 28_000,
      reason: "apply 2 died",
    });
    expect(Hosts.next(want, recent, 28_000, wait)).toEqual({ _tag: "Apply", attempt: 3 });
  });

  it("applies its generation again after a trial once it applied", () => {
    expect(
      Hosts.next(
        want,
        [switched(2, "trial", "applied", 9_000), switched(1, "apply", "applied", 5_000)],
        9_000,
      ),
    ).toEqual({ _tag: "Apply", attempt: 2 });
  });
});
