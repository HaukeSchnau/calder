import { Deploy } from "@calder-ci/core";
import { BunSocket, BunSocketServer } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import * as Agents from "#/controller/Agents.ts";
import { migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import { agentHandlers } from "#/controller/Remote.ts";
import { agentToken } from "#/Keys.ts";
import { AgentRpcs, compatibility, type HostSystem } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { config } from "./config.ts";
import { clientOf } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

type Work = Rpc.Payload<Extract<RpcGroup.Rpcs<typeof AgentRpcs>, { readonly _tag: "work" }>>;

const decodeWork = Schema.decodeUnknownSync(
  AgentRpcs.requests.get("work")!.payloadSchema,
) as unknown as (input: unknown) => Work;

const auth = { token: agentToken("key", "tower"), name: "tower" };

const system = (n: number): HostSystem => {
  const path = `/nix/store/${String(n).repeat(32)}-nixos-system-tower`;

  return { running: path, profile: path, pending: false, settled: null };
};

const work = (reading: HostSystem | null) =>
  decodeWork({
    ...auth,
    platform: "x86_64-linux",
    slots: 0,
    running: [],
    build: "b",
    compatibility,
    deploys: "tower",
    system: reading,
  });

/** Generation 7 of tower, promoted at 1 s. */
const want: Hosts.Desired = {
  host: "tower",
  generation: 7,
  system: system(1).running,
  probes: { units: [], urls: [], withinMs: 1000 },
  run: "fleet-1",
  number: 1,
  step: "deploy-tower",
  at: 1_000,
};

/** Generation 7's apply, which left tower on system 1 at `endedAt`. */
const appliedAt = (endedAt: number): Hosts.Switch => ({
  id: 2,
  job: "job-2",
  kind: "apply",
  generation: 7,
  system: system(1).running,
  status: "applied",
  reason: "",
  run: "fleet-1",
  step: "deploy-tower",
  result: {
    _tag: "Passed",
    value: Values.encode(
      Deploy.Deployed.make({
        host: "tower",
        previous: "",
        current: system(1).running,
        healthy: true,
        failedUnits: [],
      }),
    ),
    outputs: {},
    key: null,
  },
  startedAt: endedAt - 5_000,
  endedAt,
});

/** A migrated in-memory database that says each time a host's state is written, or a write of it was tried. */
const database = Effect.gen(function* () {
  const db = new DatabaseSync(":memory:");
  yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
  const written = yield* Queue.unbounded<void>();
  const tried = yield* Queue.unbounded<void>();

  const sql = yield* clientOf(db, {
    around: (text, statement) =>
      text.includes("into host_states")
        ? statement.pipe(
            Effect.tap(() => Queue.offer(written, undefined)),
            Effect.ensuring(Queue.offer(tried, undefined)),
          )
        : statement,
  });

  yield* Migrator.make({})({
    loader: Migrator.fromRecord(migrations),
    table: "calder_migrations",
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

  return {
    db,
    sql,
    /** Waits for the next write of a host's state. */
    written: Queue.take(written),
    /** Waits for the next write of a host's state that was tried, whether it landed or not. */
    tried: Queue.take(tried),
    /** What tower's row says it runs. */
    runs: Effect.map(
      Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      (all) => all.find((s) => s.host === "tower")?.system?.running,
    ),
  };
});

/**
 * A controller's agent routes on a Unix socket, which numbers its connections as the WebSocket at `/agent`
 * does (Effect RPC's socket protocol).
 */
const controller = Effect.gen(function* () {
  const data = yield* database;
  const dir = mkdtempSync(join(tmpdir(), "calder-host-reports-"));
  writeFileSync(join(dir, "key"), "key");
  const path = join(dir, "agent.sock");

  yield* Layer.build(
    RpcServer.layer(AgentRpcs).pipe(
      Layer.provide(agentHandlers),
      Layer.provide(Agents.layer),
      Layer.provide(
        config({
          agents: {
            keyFile: join(dir, "key"),
            wake: [],
            deploys: { tower: { agent: "tower", projects: ["fleet"] } },
          },
        }),
      ),
      Layer.provide(Layer.succeed(SqlClient.SqlClient)(data.sql)),
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
          {} as ChildProcessSpawner.ChildProcessSpawner["Service"],
        ),
      ),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(BunSocketServer.layer({ path })),
    ),
  );

  return { ...data, path };
});

interface Hold {
  readonly procedure: "work" | "system";
  readonly held: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const hold = (procedure: Hold["procedure"]): Hold => ({
  procedure,
  held: Deferred.makeUnsafe(),
  release: Deferred.makeUnsafe(),
});

/**
 * An agent's connection of its own to the controller at `path`, open once this returns, so connections
 * made after it are newer. With `held`, its first call of that procedure waits in the agent before it
 * goes out, as a frame buffered on its way does.
 */
const agent = (path: string, scope: Scope.Scope, held?: Hold) =>
  Effect.gen(function* () {
    const transport = yield* Layer.buildWithScope(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerNet({ path })),
        Layer.provide(RpcSerialization.layerNdjson),
      ),
      scope,
    );

    const socket = Context.get(transport, RpcClient.Protocol);
    let first = true;

    const client = yield* RpcClient.make(AgentRpcs).pipe(
      Effect.provideService(RpcClient.Protocol, {
        ...socket,
        send: (id, packet, transfers) => {
          const send = Effect.suspend(() => socket.send(id, packet, transfers));

          if (held === undefined || !first || packet._tag !== "Request") return send;

          if (packet.tag !== held.procedure) return send;
          first = false;

          return Deferred.succeed(held.held, undefined).pipe(
            Effect.andThen(Deferred.await(held.release)),
            Effect.andThen(send),
          );
        },
      }),
      Scope.provide(scope),
    );

    // A round trip: the controller has numbered this connection.
    yield* client.offer({ ...auth, slots: 0, room: null, refusing: null });

    return client;
  });

const connect = (client: Effect.Success<ReturnType<typeof agent>>, reading: HostSystem | null) =>
  client.work(work(reading)).pipe(Stream.runDrain, Effect.forkScoped);

describe("an agent's reports over its sockets", () => {
  it.live("drop one an older socket carries once the agent works on a newer one", () =>
    Effect.gen(function* () {
      const c = yield* controller;
      const late = hold("system");
      const older = yield* agent(c.path, yield* Effect.scope, late);
      const first = yield* connect(older, system(1));
      yield* c.written;

      // A periodic report on its way from the first process when the agent restarted.
      const buffered = yield* Effect.forkScoped(older.system({ ...auth, system: system(2) }));
      yield* Deferred.await(late.held);
      const newer = yield* agent(c.path, yield* Effect.scope);
      yield* connect(newer, system(3));
      yield* c.written;
      yield* Fiber.join(first);

      yield* Deferred.succeed(late.release, undefined);
      yield* Fiber.join(buffered);
      expect(yield* c.runs).toBe(system(3).running);

      yield* newer.system({ ...auth, system: system(4) });
      yield* c.written;
      expect(yield* c.runs).toBe(system(4).running);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live(
    "keep the drift a reading from before the switch would hide, held where it came from",
    () =>
      Effect.gen(function* () {
        const c = yield* controller;
        const before = { ...system(1), pending: true, settled: "job-1" };
        const after = { ...system(3), settled: "job-2" };

        const drift = Effect.map(
          Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, c.sql)),
          ([row]) =>
            Hosts.driftSince({ ...want, system: system(1).running }, [appliedAt(25_000)], row),
        );

        // Read mid-switch by the agent's first process, and held on its way while the agent restarted.
        const late = hold("system");
        const older = yield* agent(c.path, yield* Effect.scope, late);
        yield* connect(older, { ...system(1), settled: "job-1" });
        yield* c.written;
        const held = yield* Effect.forkScoped(older.system({ ...auth, system: before }));
        yield* Deferred.await(late.held);

        const newer = yield* agent(c.path, yield* Effect.scope);
        yield* connect(newer, after);
        yield* c.written;
        expect(yield* drift).toEqual(expect.any(Number));

        yield* Deferred.succeed(late.release, undefined);
        yield* Fiber.join(held);
        expect(yield* c.runs).toBe(system(3).running);
        expect(yield* drift).toEqual(expect.any(Number));
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("refuse a work call an older socket carries once the agent works on a newer one", () =>
    Effect.gen(function* () {
      const c = yield* controller;
      const late = hold("work");
      const older = yield* agent(c.path, yield* Effect.scope, late);
      const queued = yield* connect(older, system(1));
      yield* Deferred.await(late.held);
      const newer = yield* agent(c.path, yield* Effect.scope);
      yield* connect(newer, system(3));
      yield* c.written;

      yield* Deferred.succeed(late.release, undefined);
      const refused = yield* Fiber.await(queued);
      expect(Exit.isFailure(refused) && Cause.squash(refused.cause)).toMatchObject({
        _tag: "Unauthorized",
        reason: "agent tower works on a newer connection",
      });
      expect(yield* c.runs).toBe(system(3).running);

      yield* newer.system({ ...auth, system: system(4) });
      yield* c.written;
      expect(yield* c.runs).toBe(system(4).running);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("take a new connection's over an older process's, by no clock of the agent's", () =>
    Effect.gen(function* () {
      const c = yield* controller;
      const process = yield* Scope.make();
      const before = yield* agent(c.path, process);
      yield* connect(before, system(1));
      yield* c.written;
      yield* Scope.close(process, Exit.void);

      const after = yield* agent(c.path, yield* Effect.scope);
      yield* connect(after, system(2));
      yield* c.written;
      expect(yield* c.runs).toBe(system(2).running);
      yield* after.system({ ...auth, system: system(3) });
      yield* c.written;
      expect(yield* c.runs).toBe(system(3).running);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.live("go on after a write of one fails", () =>
    Effect.gen(function* () {
      const c = yield* controller;
      c.db.exec(`create trigger refused before insert on host_states
        begin select raise(abort, 'injected: the disk is full'); end`);
      const tower = yield* agent(c.path, yield* Effect.scope);
      yield* connect(tower, system(1));
      yield* c.tried;
      expect(yield* c.runs).toBeUndefined();

      c.db.exec("drop trigger refused");
      yield* tower.system({ ...auth, system: system(2) });
      yield* c.written;
      expect(yield* c.runs).toBe(system(2).running);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
});

describe("an agent's reports, as Agents takes them", () => {
  /** Agents that record what tower's reports say it runs, through `write`. */
  const recording = (write: (state: Hosts.Report) => Effect.Effect<void>) =>
    Agents.make("key", compatibility, [], null, { tower: "tower" }, write);

  /** Agents that keep what tower's reports say it runs in `records`, each also in `recorded` as it lands. */
  const kept = Effect.gen(function* () {
    const recorded = yield* Queue.unbounded<void>();
    const records: Array<string | undefined> = [];

    const agents = recording((state) =>
      Effect.sync(() => void records.push(state.system?.running)).pipe(
        Effect.andThen(Queue.offer(recorded, undefined)),
      ),
    );

    return { agents, records, recorded: Queue.take(recorded) };
  });

  const working = (agents: Agents.Agents["Service"], reading: HostSystem, socket: number) =>
    agents.connect(auth, work(reading), socket).pipe(Stream.runDrain, Effect.forkScoped);

  it.live("count in the order they arrived on one socket, whichever one's effect runs first", () =>
    Effect.gen(function* () {
      const { agents, records, recorded } = yield* kept;
      yield* working(agents, system(1), 7);
      yield* recorded;

      // The RPC server runs each call's effect on its own: the one that arrived first may run last.
      const earlier = agents.system(auth, system(2), 7);
      const later = agents.system(auth, system(3), 7);
      yield* later;
      yield* earlier;
      expect(records).toEqual([system(1).running, system(3).running]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "take only the later reports of an older socket that works again after the newer one left",
    () =>
      Effect.gen(function* () {
        const { agents, records, recorded } = yield* kept;
        yield* working(agents, system(1), 1);
        yield* recorded;
        const newer = yield* working(agents, system(2), 2);
        yield* recorded;
        yield* Fiber.interrupt(newer);

        // Its connect may carry what it read before the newer one did; its next report says what runs now.
        const connected = yield* Queue.unbounded<void>();

        yield* working(agents, system(1), 1).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                if (String([message].flat()[0]).endsWith(" connected"))
                  Queue.offerUnsafe(connected, undefined);
              }),
            ]),
          ),
        );

        yield* Queue.take(connected);
        yield* agents.system(auth, system(3), 1);
        yield* recorded;
        expect(records).toEqual([system(1).running, system(2).running, system(3).running]);
      }).pipe(Effect.scoped),
  );

  it.live("replace what a controller before a restart kept, from the first report", () =>
    Effect.gen(function* () {
      const data = yield* database;

      const write = (state: Hosts.Report) =>
        Hosts.report(state).pipe(
          Effect.provideService(SqlClient.SqlClient, data.sql),
          Effect.orDie,
        );

      const was = yield* working(recording(write), system(1), 40);
      yield* data.written;
      expect(yield* data.runs).toBe(system(1).running);
      yield* Fiber.interrupt(was);

      // Sockets count from 0 again in the next controller.
      yield* working(recording(write), system(2), 0);
      yield* data.written;
      expect(yield* data.runs).toBe(system(2).running);
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
});

describe("a host's kept report", () => {
  it.live("keeps the agent's record of switches, and since when the host runs what it does", () =>
    Effect.gen(function* () {
      const data = yield* database;

      const write = (system: HostSystem | null, reportedAt: number, agent = "tower") =>
        Hosts.report({ host: "tower", agent, system, reportedAt }).pipe(
          Effect.provideService(SqlClient.SqlClient, data.sql),
          Effect.orDie,
        );

      const kept = Effect.map(
        Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, data.sql)),
        ([row]) => row,
      );

      yield* write({ ...system(1), pending: true, settled: "job-1" }, 1_000);
      expect(yield* kept).toMatchObject({
        system: { ...system(1), pending: true, settled: "job-1" },
        seenAt: 1_000,
      });

      // The same system once its switch settled: since when it runs it stays.
      yield* write({ ...system(1), settled: "job-2" }, 2_000);
      expect(yield* kept).toMatchObject({
        system: { ...system(1), settled: "job-2" },
        reportedAt: 2_000,
        seenAt: 1_000,
      });

      yield* write({ ...system(1), profile: system(2).profile }, 3_000);
      expect((yield* kept)!.seenAt).toBe(3_000);
      yield* write(system(2), 4_000);
      expect((yield* kept)!.seenAt).toBe(4_000);

      // Another agent's word is new, whatever it says; an older agent says nothing of switches.
      yield* write({ running: system(2).running, profile: system(2).profile }, 5_000, "mbp");
      expect(yield* kept).toMatchObject({
        system: { running: system(2).running, profile: system(2).profile },
        seenAt: 5_000,
      });
      expect((yield* kept)!.system).not.toHaveProperty("pending");
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
});
