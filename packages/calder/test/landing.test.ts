// How a default branch's runs reach the deployment while newer ones come (Landing.ts).
import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { Away } from "#/controller/Agents.ts";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import * as Fleet from "#/controller/Fleet.ts";
import type { Hosting, Repo } from "#/controller/Forge.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { type ActiveJob, Jobs } from "#/controller/Jobs.ts";
import * as Landing from "#/controller/Landing.ts";
import * as Leases from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import { handlers } from "#/controller/WorkerServer.ts";
import { Runs } from "#/controller/Workflow.ts";
import { taskKey } from "#/Keys.ts";
import { type JobResult, type PlannedStep, WorkerRpcs } from "#/Protocol.ts";
import { config } from "./config.ts";
import { drive, noEstimates, noHosts, noReports, sha, step } from "./drive.ts";
import * as forge from "./forge.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** Lets every other fiber get as far as it can. */
const turns = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

const unused = () => Effect.die(new Error("not used by these tests"));
const push = '{"_tag":"Push","branch":"main"}';

/** A step of a run's plan and how far it got. */
interface At {
  readonly name: string;
  readonly status: Domain.StepStatus;
  readonly after?: ReadonlyArray<string>;
  /** Steps whose end it waits for, however they end. */
  readonly exits?: ReadonlyArray<string>;
  /** Its lease: the project's, or a named one. */
  readonly lease?: boolean | string;
  readonly promotes?: boolean;
  readonly host?: string;
  /** Whether it only promotes to the host, without waiting for it. */
  readonly promote?: boolean;
  /** What its result is reused by, its name by default. */
  readonly key?: string;
}

const planned = (at: At) =>
  ({
    ...step,
    name: at.name,
    kind: at.host !== undefined ? "deploy" : at.promotes === true ? "action" : "task",
    needs: [],
    after: at.after ?? [],
    exits: at.exits ?? [],
    detail: at.name,
    ...(at.host !== undefined
      ? {
          deploy: {
            host: at.host,
            system: "system",
            probes: { units: [], urls: [], withinMs: 1 },
            promote: at.promote ?? false,
          },
        }
      : at.promotes === true
        ? { action: { deploy: true, secrets: [], preview: false } }
        : {
            task: {
              shell: null,
              keyBase: at.key ?? at.name,
              inputs: [],
              interpolates: [],
              shards: null,
              each: null,
              deps: "deps",
              outputs: [],
              secrets: [],
              platform: null,
              offload: true,
              preview: false,
              lease: at.lease ?? false,
            },
          }),
  }) as unknown as PlannedStep;

/** A run of a push to main at `revision`, its number by default, which began `number` minutes after 0. */
const run = (
  number: number,
  steps: ReadonlyArray<At>,
  options: {
    readonly revision?: number;
    readonly status?: string;
    readonly event?: string;
    /** Whether its revision was main's head as it came, as unless it names another one. */
    readonly head?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = `app-${number}`;
    yield* insertRun(id, {
      at: number * 60_000,
      branch: "main",
      sha: `rev-${options.revision ?? number}`,
      status: options.status ?? "running",
      event: options.event ?? push,
    });
    yield* sql`update runs set head = ${(options.head ?? options.revision === undefined) ? 1 : 0} where id = ${id}`;

    for (const [position, at] of steps.entries())
      yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
        values (${id}, ${at.name}, 'task', ${at.status}, ${JSON.stringify(planned(at))}, ${position}, 's')`;
  }).pipe(Effect.orDie);

const set = (number: number, name: string, status: Domain.StepStatus) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`update steps set status = ${status} where run_id = ${`app-${number}`} and name = ${name}`,
  ).pipe(Effect.orDie);

/** The controller's side of deploys, whose leases are kept in the database, as a restart finds them again. */
const controller = (forgeAt: {
  /** Main's head at the forge, which may take its time or fail. */
  readonly head: () => Effect.Effect<string>;
  /** Whether main descends from a revision, which git may take its time to say. */
  readonly on?: (revision: string) => Effect.Effect<boolean>;
}) =>
  Effect.gen(function* () {
    const jobs = new Map<string, ActiveJob>();

    const services = Layer.mergeAll(
      config(),
      Leases.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(Jobs)({
            authorize: (id: string) => Effect.succeed(jobs.get(id)!),
            get: () => undefined,
            adopted: () => [],
          } as unknown as Jobs["Service"]),
        ),
      ),
      Layer.succeed(Fleet.Fleet)({
        deployTargets: () => Effect.succeed({ targets: [], unreachable: [] }),
      } as unknown as Fleet.Fleet["Service"]),
      Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
      forge.gitea({ head: forgeAt.head } as unknown as Gitea["Service"]),
      Layer.succeed(Mirror)({
        fetch: () => Effect.void,
        contains: (_project: string, _head: string, revision: string) =>
          forgeAt.on?.(revision) ?? Effect.succeed(true),
      } as unknown as Mirror["Service"]),
      Layer.succeed(Projects)({
        get: () => ({ name: "app", repo: "schnau/app", defaultBranch: "main" }),
      } as unknown as Projects["Service"]),
      Layer.succeed(Cache)({ has: unused, publish: unused } as unknown as Cache["Service"]),
      Layer.succeed(Comments)({} as unknown as Comments["Service"]),
      noHosts,
      noEstimates,
      noReports,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(ChildProcessSpawner.make(unused)),
    );

    const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
      Effect.provide(handlers.pipe(Layer.provide(services))),
    );

    /** Asks for the lease as `name` of run `number`, whose worker has to `end` before another gets it. */
    const acquire = (number: number, name: string) =>
      Effect.gen(function* () {
        const row = (yield* Rows.loadRun(`app-${number}`))!;
        const id = `${name}@${number}`;
        const scope = yield* Scope.make();

        jobs.set(id, {
          id,
          tokenHash: "",
          delivering: Semaphore.makeUnsafe(1),
          spec: {
            _tag: "Step",
            run: {
              id: row.id,
              project: "app",
              number,
              revision: row.sha,
              branch: "main",
              trust: "trusted",
              event: JSON.parse(row.event) as Domain.Event,
            },
            step: name,
          } as ActiveJob["spec"],
          pool: "default-branch",
          template: "calder-job-default-branch",
          remote: false,
          persisted: true,
          running: true,
          onEvent: () => Effect.void,
          result: yield* Deferred.make<JobResult>(),
          samples: [],
          scope,
          lease: undefined,
        });

        return yield* client.fleetAcquire({ job: id, token: "", project: "app" });
      });

    return {
      acquire,
      end: (number: number, name: string) =>
        client.fleetRelease({ job: `${name}@${number}`, token: "" }),
      head: (number: number, name: string) =>
        client.gitHead({ job: `${name}@${number}`, token: "", branch: "main" }),
    };
  });

const deploy = (status: Domain.StepStatus, after: ReadonlyArray<string> = []): At => ({
  name: "deploy",
  status,
  lease: true,
  after,
});

/** What the run's row says of its deploys. */
const facts = (number: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`select began, gave_way from runs where id = ${`app-${number}`}`,
  ).pipe(Effect.map((rows) => rows[0]));

const at = (revision: number) => ({ head: () => Effect.succeed(`rev-${revision}`) });

describe("a default branch's older run", () => {
  it.effect("deploys though the branch moved on, and the newer run after it", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      const { acquire, end } = yield* controller(at(11));

      expect((yield* acquire(10, "deploy"))._tag).toBe("Held");
      yield* end(10, "deploy");
      yield* set(10, "deploy", "passed");
      expect((yield* acquire(11, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("lets no newer deploy in between its last check and its own deploy", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      const checked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<boolean>();

      // Asked last, once no newer deploy was found.
      const { acquire, end } = yield* controller({
        ...at(11),
        on: () => Deferred.succeed(checked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      });

      const older = yield* Effect.forkChild(acquire(10, "deploy"));
      yield* Deferred.await(checked);
      yield* set(11, "test", "passed");
      const newer = yield* Effect.forkChild(acquire(11, "deploy"));
      yield* turns;
      expect(newer.pollUnsafe()).toBeUndefined();

      yield* Deferred.succeed(answer, true);
      expect((yield* Fiber.join(older))._tag).toBe("Held");
      yield* turns;
      expect(newer.pollUnsafe()).toBeUndefined();
      yield* end(10, "deploy");
      expect((yield* Fiber.join(newer))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("gives way to a newer run that promoted a host since its last check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [
        { name: "deploy-server", status: "running", host: "server" },
        { name: "test", status: "running" },
        deploy("pending", ["test"]),
      ]);

      // A host's promotion takes no lease, so the lease doesn't hold it off.
      const { acquire } = yield* controller({
        ...at(11),
        on: () =>
          sql`update runs set began = 'deploy-server' where id = 'app-11'`.pipe(
            Effect.orDie,
            Effect.as(true),
          ),
      });

      expect(yield* acquire(10, "deploy")).toMatchObject({
        _tag: "Stale",
        reason: "#11 of a newer revision began to deploy with deploy-server",
      });
      expect(yield* sql`select run from lease_steps`).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("gives way to a newer run that got there while the forge was asked, for good", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<string>();

      const { acquire, end } = yield* controller({
        head: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      });

      const older = yield* Effect.forkChild(acquire(10, "deploy"));
      yield* Deferred.await(asked);
      // The newer run gets there while the forge is still asked about the older one.
      yield* set(11, "test", "passed");
      const newer = yield* Effect.forkChild(acquire(11, "deploy"));
      yield* Effect.yieldNow;
      expect(newer.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(answer, "rev-11");

      expect(yield* Fiber.join(older)).toMatchObject({ _tag: "Stale" });
      expect((yield* Fiber.join(newer))._tag).toBe("Held");
      yield* end(11, "deploy");
      yield* set(11, "deploy", "passed");
      expect((yield* acquire(10, "deploy"))._tag).toBe("Replaced");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "never follows a newer deploy that failed, also of another step, with the forge down and after a restart",
    () =>
      Effect.gen(function* () {
        yield* run(9, [deploy("running")]);
        yield* run(10, [deploy("running")]);
        yield* run(11, [
          { name: "migrate", status: "running", lease: true },
          deploy("pending", ["migrate"]),
        ]);
        const first = yield* controller(at(11));
        expect((yield* first.acquire(11, "migrate"))._tag).toBe("Held");
        yield* first.end(11, "migrate");
        yield* set(11, "migrate", "failed");
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`update runs set status = 'failed' where id = 'app-11'`,
        );
        const why = { _tag: "Stale", reason: expect.stringContaining("#11") };
        expect(yield* first.acquire(10, "deploy")).toMatchObject(why);

        // What the database knows doesn't need the forge, nor the controller that granted the lease.
        const later = yield* controller({ head: () => Effect.die(new Error("the forge is down")) });
        expect(yield* later.acquire(9, "deploy")).toMatchObject(why);
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("steps aside for a newer run that has only the same deploy left", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "passed" }, deploy("pending", ["test"])]);
      const { acquire } = yield* controller(at(11));

      expect(yield* acquire(10, "deploy")).toMatchObject({
        _tag: "Stale",
        reason: "#11 of a newer revision is about to deploy deploy",
      });

      // One that still waits for a step to end isn't there yet.
      yield* run(12, [deploy("running")]);
      yield* run(13, [
        { name: "backup", status: "running" },
        { ...deploy("pending"), exits: ["backup"] },
      ]);
      yield* set(11, "deploy", "skipped");
      expect((yield* (yield* controller(at(13))).acquire(12, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys nothing more once it gave a deploy up, though its branch came back", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running"), { name: "promote", status: "running", promotes: true }]);
      yield* run(11, [{ name: "test", status: "passed" }, deploy("pending", ["test"])]);
      expect((yield* (yield* controller(at(11))).acquire(10, "deploy"))._tag).toBe("Stale");
      expect(yield* facts(10)).toEqual({ began: null, gave_way: 1 });

      // Nothing the newer run has left holds the older one off any more, but one of its deploys is missing.
      yield* set(11, "test", "failed");
      expect((yield* (yield* controller(at(11))).acquire(10, "promote"))._tag).toBe("Replaced");
      // As one of its deploys is missing, it would never count as deployed.
      expect((yield* (yield* controller(at(10))).acquire(10, "promote"))._tag).toBe("Replaced");
      expect(yield* facts(10)).toEqual({ began: null, gave_way: 1 });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect.each([
    ["ran its failed steps again", "update runs set retries = 1 where id = 'app-10'"],
    ["reruns another run", "update runs set rerun_of = 'app-9' where id = 'app-10'"],
    ["was superseded", "update runs set status = 'cancelled' where id = 'app-10'"],
  ] as const)("doesn't deploy once the branch moved on when it %s", ([, change]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      yield* sql.unsafe(change);
      expect((yield* (yield* controller(at(11))).acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("goes by the same rules while the forge is down", () =>
    Effect.gen(function* () {
      const down = { head: () => Effect.die(new Error("the forge is down")) };
      yield* run(9, [deploy("passed")], { status: "passed" });
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      // A rerun of an old revision.
      yield* run(12, [deploy("running")], { revision: 9 });
      expect((yield* (yield* controller(down)).acquire(12, "deploy"))._tag).toBe("Stale");

      // One a force-push dropped, as far as the mirror tells.
      const dropped = yield* controller({ ...down, on: () => Effect.succeed(false) });
      expect((yield* dropped.acquire(10, "deploy"))._tag).toBe("Stale");
      yield* Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`update runs set gave_way = null where id = 'app-10'`,
      );
      expect((yield* (yield* controller(down)).acquire(10, "deploy"))._tag).toBe("Held");
      // The newest revision Calder knows.
      yield* set(11, "test", "passed");
      expect((yield* (yield* controller(down)).acquire(11, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys never after a newer one, though the forge told of its push later", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [deploy("running")], { revision: 9, head: false });
      const { acquire, end } = yield* controller(at(10));
      expect((yield* acquire(10, "deploy"))._tag).toBe("Held");
      yield* end(10, "deploy");
      expect((yield* acquire(11, "deploy"))._tag).toBe("Stale");

      // Nor when the forge's answer is as old as the revision.
      yield* run(12, [deploy("running")], { revision: 8, head: false });
      expect((yield* (yield* controller(at(8))).acquire(12, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("doesn't deploy before the head either, whose deploy it would then hold off", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      // A rerun of the old revision, which an old answer of the forge calls the head.
      yield* run(12, [deploy("running")], { revision: 10 });
      expect((yield* (yield* controller(at(10))).acquire(12, "deploy"))._tag).toBe("Stale");
      yield* set(11, "test", "passed");
      expect((yield* (yield* controller(at(11))).acquire(11, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect.each([
    [
      "is a manual run the branch moved past",
      `update runs set event = '{"_tag":"Manual","branch":"main"}' where id = 'app-11'`,
    ],
    ["gave another deploy up", "update runs set gave_way = 1 where id = 'app-11'"],
  ] as const)("doesn't step aside for a newer run that %s", ([, change]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [deploy("pending")]);
      yield* run(12, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      yield* sql.unsafe(change);
      expect((yield* (yield* controller(at(12))).acquire(10, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("follows no newer deploy, though its revision was run again since", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "migrate", status: "running", lease: true }]);
      const { acquire, end } = yield* controller(at(11));
      expect((yield* acquire(11, "migrate"))._tag).toBe("Held");
      yield* end(11, "migrate");
      yield* run(12, [], { revision: 10 });
      expect(yield* acquire(10, "deploy")).toMatchObject({
        _tag: "Stale",
        reason: "#11 of a newer revision began to deploy with migrate",
      });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("doesn't deploy past its branch when nothing says it was the head", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }]);
      // Such as a forced rerun by a controller from before.
      yield* sql`update runs set head = null where id = 'app-10'`;
      expect((yield* (yield* controller(at(11))).acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys the head with the forge down, though an older push was told later", () =>
    Effect.gen(function* () {
      const manual = '{"_tag":"Manual","branch":"main"}';
      yield* run(10, [deploy("running")], { event: manual });
      yield* run(11, [], { revision: 9 });
      const { acquire } = yield* controller({ head: () => Effect.die(new Error("down")) });
      expect((yield* acquire(10, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys the head though nothing says it was, after what an older run deployed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [deploy("running")]);
      yield* sql`update runs set began = 'deploy' where id = 'app-10'`;
      yield* sql`update runs set head = null where id = 'app-11'`;
      expect((yield* (yield* controller(at(11))).acquire(11, "deploy"))._tag).toBe("Held");
      expect(yield* sql`select began, head from runs where id = 'app-11'`).toEqual([
        { began: "deploy", head: 1 },
      ]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("isn't held off by an old revision's rerun that had the lease before an update", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [deploy("running")]);
      yield* run(12, [], { revision: 10, status: "passed" });
      yield* sql`update runs set head = null, began = 'promote' where id = 'app-12'`;
      expect((yield* (yield* controller(at(11))).acquire(11, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("that came once its branch was past it stays so, whatever the forge says later", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")], { revision: 9 });
      yield* Landing.isHead("app-10");
      expect(yield* sql`select head from runs`).toEqual([{ head: 0 }]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "retried, follows no revision only a rerun deployed before an update, with the forge down",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* run(10, [{ ...deploy("running"), name: "server" }]);
        yield* run(11, [deploy("cancelled")], { status: "cancelled" });
        yield* run(12, [deploy("passed")], { revision: 11, status: "passed" });
        yield* sql`update runs set head = null, rerun_of = iif(number = 12, 'app-11', null),
        retries = iif(number = 10, 1, 0)`;
        yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy', 12)`;
        yield* TestClock.setTime(9 * 86_400_000);
        yield* Landing.catchUp;
        const { acquire } = yield* controller({ head: () => Effect.die(new Error("down")) });
        expect((yield* acquire(10, "server"))._tag).toBe("Stale");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "doesn't step aside for a newer run's step of the same name that isn't its deploy",
    () =>
      Effect.gen(function* () {
        yield* run(10, [deploy("running")]);
        yield* run(11, [{ name: "deploy", status: "pending", lease: "store" }]);
        expect((yield* (yield* controller(at(11))).acquire(10, "deploy"))._tag).toBe("Held");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("steps aside for a manual run of the head", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [deploy("pending")], {
        event: '{"_tag":"Manual","branch":"main"}',
        head: true,
      });
      expect((yield* (yield* controller(at(11))).acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys the head with the forge down, though a manual run of it came before", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("passed")], { status: "passed" });
      const manual = '{"_tag":"Manual","branch":"main"}';
      yield* run(11, [deploy("passed")], { status: "passed", event: manual });
      yield* run(12, [deploy("running")], { revision: 11, head: true });
      const { acquire } = yield* controller({ head: () => Effect.die(new Error("down")) });
      expect((yield* acquire(12, "deploy"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys nothing once cancelled, though its branch is at it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);

      // Cancelled between the check and the grant.
      const { acquire } = yield* controller({
        head: () =>
          sql`update runs set status = 'cancelled' where id = 'app-10'`.pipe(
            Effect.orDie,
            Effect.as("rev-10"),
          ),
      });

      expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
      expect(yield* sql`select run from lease_steps`).toEqual([]);
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys nothing once another of its deploys gave way since its last check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "test", status: "running" }]);

      const { acquire } = yield* controller({
        ...at(11),
        on: () =>
          Landing.giveWay("app-10").pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.as(true),
          ),
      });

      expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
      expect(yield* facts(10)).toEqual({ began: null, gave_way: 1 });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("notes that it gives way as it is decided, before the step ends", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [deploy("pending")]);

      const { stale } = Landing.current(
        {
          id: "app-10",
          project: "app",
          number: 10,
          sha: "rev-10",
          branch: "main",
          event: { _tag: "Push", branch: "main" },
          step: "deploy",
        },
        {
          hosting: at(11) as unknown as Hosting["Service"],
          mirror: {} as unknown as Mirror["Service"],
          repo: "schnau/app" as Repo,
        },
      );

      expect(yield* stale).toContain("is about to deploy");
      expect(yield* facts(10)).toEqual({ began: null, gave_way: 1 });
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("deploys no manual run of an old revision while the forge is down", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [deploy("running")], {
        revision: 5,
        event: '{"_tag":"Manual","branch":"main"}',
      });
      const { acquire } = yield* controller({ head: () => Effect.die(new Error("down")) });
      expect((yield* acquire(11, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("counts a revision from its push, not from a check of it before", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(9, [], { revision: 11, status: "passed", event: '{"_tag":"Check","ref":"main"}' });
      yield* sql`update runs set trust = 'pr' where id = 'app-9'`;
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "migrate", status: "running", lease: true }]);
      yield* run(12, [{ name: "test", status: "running" }]);
      const { acquire, end } = yield* controller(at(12));
      expect((yield* acquire(11, "migrate"))._tag).toBe("Held");
      yield* end(11, "migrate");
      expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("lets a newer run deploy whose clock reads the same or an earlier time", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "migrate", status: "running", lease: true }]);
      yield* sql`update runs set created_at = 5`;
      yield* sql`update runs set created_at = 4 where id = 'app-11'`;
      const { acquire, end } = yield* controller(at(11));
      expect((yield* acquire(11, "migrate"))._tag).toBe("Held");
      yield* end(11, "migrate");
      expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "remembers a newer run's deploy after a later run of an old revision had the lease",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* run(9, [], { status: "passed" });
        yield* run(10, [deploy("running")]);
        yield* run(11, [{ name: "migrate", status: "running", lease: true }]);
        const { acquire, end } = yield* controller(at(11));
        expect((yield* acquire(11, "migrate"))._tag).toBe("Held");
        yield* end(11, "migrate");
        yield* run(12, [], { revision: 9 });
        yield* sql`update lease_steps set run = 12`;
        expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("doesn't deploy as a rerun of an old revision, nor once a force-push dropped it", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      yield* run(12, [deploy("running")], { revision: 10 });
      expect((yield* (yield* controller(at(11))).acquire(12, "deploy"))._tag).toBe("Stale");

      yield* run(13, [deploy("running")]);

      const dropped = yield* controller({
        ...at(14),
        on: (revision) => Effect.succeed(revision !== "rev-13"),
      });

      expect((yield* dropped.acquire(13, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );
});

describe("a default branch's head", () => {
  it.effect("follows no later run's deploy, which the forge's answer may be older than", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("running")]);
      yield* run(11, [{ name: "migrate", status: "running", lease: true }]);
      const heads = ["rev-11", "rev-10"];

      const { acquire, end } = yield* controller({
        head: () => Effect.sync(() => heads.shift()!),
      });

      expect((yield* acquire(11, "migrate"))._tag).toBe("Held");
      yield* end(11, "migrate");
      expect((yield* acquire(10, "deploy"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("deploys after a newer revision's when a force-push went back to it", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("passed")], { status: "passed" });
      yield* run(11, [deploy("running")]);
      const { acquire, end } = yield* controller(at(11));
      expect((yield* acquire(11, "deploy"))._tag).toBe("Held");
      yield* end(11, "deploy");

      yield* run(12, [deploy("running")], { revision: 10, head: true });
      expect((yield* (yield* controller(at(10))).acquire(12, "deploy"))._tag).toBe("Held");

      // The one it dropped follows no more, though the forge doesn't say so.
      yield* set(11, "deploy", "running");
      const down = yield* controller({ head: () => Effect.die(new Error("the forge is down")) });
      expect((yield* down.acquire(11, "deploy"))._tag).toBe("Replaced");
      expect(yield* facts(11)).toEqual({ began: "deploy", gave_way: 1 });
      yield* run(13, [{ name: "other", status: "running", lease: true }], { revision: 11 });
      expect((yield* down.acquire(13, "other"))._tag).toBe("Stale");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );
});

describe("a promotion", () => {
  const promote = (status: Domain.StepStatus, after: ReadonlyArray<string> = []): At => ({
    name: "promote",
    status,
    promotes: true,
    after,
  });

  it.effect(
    "is told its own revision is the branch's while it holds the lease and may deploy",
    () =>
      Effect.gen(function* () {
        yield* run(10, [promote("running")]);
        yield* run(11, [{ name: "test", status: "running" }, promote("pending", ["test"])]);
        const { acquire, end, head } = yield* controller(at(11));

        expect((yield* acquire(10, "promote"))._tag).toBe("Held");
        expect(yield* head(10, "promote")).toBe("rev-10");
        yield* end(10, "promote");
        expect(yield* head(10, "promote")).toBe("rev-11");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("hears another head than its own once a newer run began, with the forge down too", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [promote("running")]);
      let answer = Effect.succeed("rev-10");
      const { acquire, head } = yield* controller({ head: () => Effect.suspend(() => answer) });
      expect((yield* acquire(10, "promote"))._tag).toBe("Held");

      yield* run(11, [{ name: "deploy-server", status: "running", host: "server" }]);
      answer = Effect.die(new Error("the forge is down"));
      expect(yield* head(10, "promote")).toBe("rev-10");
      yield* sql`update runs set began = 'deploy-server' where id = 'app-11'`;
      expect(yield* head(10, "promote")).toBe("rev-11");
      // An answer from before the push.
      answer = Effect.succeed("rev-10");
      expect(yield* head(10, "promote")).toBe("rev-11");
      // One that never comes.
      answer = Effect.never;
      const heard = yield* Effect.forkChild(head(10, "promote"));
      yield* TestClock.adjust("10 seconds");
      expect(heard.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(heard)).toBe("rev-11");
      // Cancelled with no newer revision to name.
      yield* sql`delete from runs where id = 'app-11'`;
      answer = Effect.succeed("rev-10");
      expect(yield* head(10, "promote")).toBe("0".repeat(40));
      expect(yield* facts(10)).toEqual({ began: "promote", gave_way: 1 });
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect(
    "hears the head the forge named though git can't say in time whether it is past it",
    () =>
      Effect.gen(function* () {
        yield* run(10, [promote("running")]);
        let head = "rev-10";
        let wait = 0;

        // A force-push took the revision off the branch, and Calder has no run of the new head yet.
        const promotion = yield* controller({
          head: () => Effect.sync(() => head).pipe(Effect.delay(wait)),
          on: () => Effect.never,
        });

        expect((yield* promotion.acquire(10, "promote"))._tag).toBe("Held");
        head = "rev-11";
        wait = 3000;
        const heard = yield* Effect.forkChild(promotion.head(10, "promote"));
        yield* TestClock.adjust("9 seconds");
        expect(heard.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(heard)).toBe("rev-11");
      }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("isn't granted the lease when the forge takes its time and git then can't say", () =>
    Effect.gen(function* () {
      yield* run(10, [promote("running")]);

      const { acquire } = yield* controller({
        head: () => Effect.succeed("rev-11").pipe(Effect.delay("3 seconds")),
        on: () => Effect.never,
      });

      const asked = yield* Effect.forkChild(acquire(10, "promote"));
      yield* TestClock.adjust("9 seconds");
      expect(asked.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(asked))._tag).toBe("Replaced");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );

  it.effect("of an old revision's rerun never counts as the step's newest deploy", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(9, [promote("passed")], { status: "passed" });
      yield* run(11, [promote("running")]);
      yield* run(12, [promote("running")], { revision: 9 });
      const { acquire } = yield* controller(at(11));

      expect((yield* acquire(12, "promote"))._tag).toBe("Replaced");
      expect(yield* sql`select run from lease_steps`).toEqual([]);
      expect((yield* acquire(11, "promote"))._tag).toBe("Held");
    }).pipe(Effect.provide(sqlite), Effect.scoped),
  );
});

describe("a push to the default branch", () => {
  const away: Away = { since: 1 } as unknown as Away;
  const here = () => Effect.succeed(null);

  /** The run that goes on beside a push of run 20, of those older ones it would replace. */
  const kept = (
    awaySince: (host: string) => Effect.Effect<Away | null> = here,
    has: (revision: string) => Effect.Effect<boolean> = () => Effect.succeed(true),
  ) =>
    Effect.flatMap(
      Rows.replaced({
        project: "app",
        event: { _tag: "Push", branch: "main" },
        branch: "main",
        pr: null,
        number: 20,
        sha: "rev-20",
        landing: { head: true },
      }),
      (older) => Landing.oldest(older, awaySince, has),
    );

  it.effect("keeps the oldest run whose deploy is still to come, and no other", () =>
    Effect.gen(function* () {
      yield* run(10, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      yield* run(11, [{ name: "test", status: "running" }, deploy("pending", ["test"])]);
      yield* run(20, []);
      expect(yield* kept()).toBe("app-10");
      // Once that deployed, the next one is the oldest.
      yield* set(10, "test", "passed");
      yield* set(10, "deploy", "passed");
      expect(yield* kept()).toBe("app-11");
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps none whose deploy can't come any more, or that has none of the project's", () =>
    Effect.gen(function* () {
      // The deploy waits, through another step, for one that failed.
      yield* run(10, [
        { name: "build", status: "failed" },
        { name: "sign", status: "pending", after: ["build"] },
        deploy("pending", ["sign"]),
      ]);
      yield* run(11, [{ name: "test", status: "running" }]);
      // A store upload has a lease of its own, and may take hours.
      yield* run(12, [
        deploy("passed"),
        { name: "upload", status: "running", lease: "store", after: ["deploy"] },
      ]);
      yield* run(13, [deploy("pending")], { event: '{"_tag":"Schedule","cron":"0 * * * *"}' });
      // It hasn't planned.
      yield* run(14, [], { status: "planning" });
      yield* run(20, []);
      expect(yield* kept()).toBeUndefined();
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect.each([
    ["began a deploy after it", "update runs set began = 'deploy' where id = 'app-11'"],
    ["took its deploy over", "update runs set gave_way = 1 where id = 'app-10'"],
    ["came after it was run again", "update runs set retries = 1 where id = 'app-10'"],
  ] as const)("keeps none that may not deploy any more, as a newer run %s", ([, change]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [deploy("queued")]);
      yield* run(11, [deploy("failed")], { status: "failed" });
      yield* run(20, []);
      expect(yield* kept()).toBe("app-10");
      yield* sql.unsafe(change);
      expect(yield* kept()).toBeUndefined();
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps the next one when an older one is forgotten meanwhile", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* run(10, [], { status: "planning" });
      yield* run(11, [deploy("queued")]);
      const older = ["app-10", "app-11"];

      // Its plan matched no rule, right after it was read.
      const load = vi.spyOn(Rows, "loadRun").mockImplementationOnce((id) =>
        Effect.gen(function* () {
          const [row] = yield* sql<Rows.RunRow>`select * from runs where id = ${id}`;
          yield* sql`delete from steps where run_id = ${id}`;
          yield* sql`delete from runs where id = ${id}`;

          return row;
        }).pipe(Effect.orDie),
      );

      const kept = yield* Landing.oldest(older, here, () => Effect.succeed(true));
      load.mockRestore();
      expect(kept).toBe("app-11");
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps none whose revision a force-push took off the branch", () =>
    Effect.gen(function* () {
      yield* run(10, [deploy("queued")]);
      yield* run(11, [deploy("queued")]);
      yield* run(20, []);
      expect(yield* kept(here, (revision) => Effect.succeed(revision !== "rev-10"))).toBe("app-11");
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps one whose build passed, whatever became of what that waited for", () =>
    Effect.gen(function* () {
      yield* run(10, [
        { name: "generate", status: "failed" },
        { name: "build", status: "reused", after: ["generate"] },
        { name: "test", status: "running" },
        deploy("pending", ["build", "test"]),
      ]);
      yield* run(20, []);
      expect(yield* kept()).toBe("app-10");
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps none whose deploy waits for a step that was skipped", () =>
    Effect.gen(function* () {
      yield* run(10, [{ name: "build", status: "skipped" }, deploy("pending", ["build"])]);
      yield* run(20, []);
      expect(yield* kept()).toBeUndefined();
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("keeps none that only waits for a host that is away", () =>
    Effect.gen(function* () {
      yield* run(10, [
        { name: "deploy-laptop", status: "running", host: "laptop" },
        { name: "deploy-server", status: "passed", host: "server" },
      ]);
      yield* run(20, []);
      const laptop = (host: string) => Effect.succeed(host === "laptop" ? away : null);
      expect(yield* kept(laptop)).toBeUndefined();
      expect(yield* kept()).toBe("app-10");
      yield* set(10, "deploy-server", "queued");
      expect(yield* kept(laptop)).toBe("app-10");
      // A promotion doesn't wait for the host.
      yield* run(9, [{ name: "promote-laptop", status: "running", host: "laptop", promote: true }]);
      expect(yield* kept(laptop)).toBe("app-9");
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a run of the default branch", () => {
  it.live("deploys while newer pushes come, of which only the newest runs beside it", () =>
    Effect.gen(function* () {
      const [second, third] = ["6".repeat(40), "7".repeat(40)];
      const pushed = yield* Deferred.make<void>();
      const seen: Array<string> = [];
      let head = sha;

      const statuses = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ id: string; status: string }>`select id, status from runs order by number`,
      ).pipe(Effect.map((rows) => Object.fromEntries(rows.map((r) => [r.id, r.status]))));

      const { status, steps } = yield* drive({
        steps: [planned({ name: "test", status: "pending" }), planned(deploy("pending", ["test"]))],
        // Each revision deploys something else.
        plans: (job) =>
          Effect.succeed({
            _tag: "Planned",
            plan: {
              version: 1,
              app: null,
              trust: "trusted",
              reuse: "all",
              schedules: [],
              steps: [
                planned({ name: "test", status: "pending" }),
                planned({ ...deploy("pending", ["test"]), key: `deploy ${job.run.id}` }),
              ],
            },
          }),
        defaultBranch: {
          get head() {
            return head;
          },
          ancestors: [second, sha],
        },
        // The driven run is app-2.
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`insert into counters (name, value) values ('run:app', 2)`,
        ),
        work: (name, _event, _gate, job) =>
          job.run.id === "app-2" && name === "test"
            ? Deferred.await(pushed)
            : Effect.sync(() => void seen.push(`${job.run.id} ${name}`)),
        meanwhile: Effect.gen(function* () {
          const runs = yield* Runs;
          const event = { _tag: "Push", branch: "main" } as const;
          yield* Effect.repeat(Rows.loadStep("app-2", "test"), {
            until: (row) => row?.status === "running",
            schedule: Schedule.spaced("10 millis"),
          });

          // The mirror has the history of a revision it knows.
          yield* (yield* Mirror).fetch("app");

          for (const revision of [second, third]) {
            head = revision;
            yield* runs.create({ project: "app", event, sha: revision });
          }

          const { "app-2": oldest, "app-3": between, "app-4": newest } = yield* statuses;
          expect([oldest, between]).toEqual(["running", "cancelled"]);
          expect(newest).not.toBe("cancelled");
          yield* Deferred.succeed(pushed, undefined);
        }).pipe(Effect.orDie),
      });

      expect(status).toBe("passed");
      expect(steps.get("deploy")?.status).toBe("passed");
      expect(seen).not.toContain("app-3 deploy");
    }),
  );

  it.live("doesn't deploy after a newer one that took an earlier result, as a revert does", () =>
    Effect.gen(function* () {
      const [before, revert] = ["1".repeat(40), "3".repeat(40)];
      const reverted = yield* Deferred.make<void>();
      const test = { name: "test", status: "pending" } as const;
      let newer: unknown;
      let older: string | undefined;

      yield* drive({
        steps: [
          planned({ ...test, key: "test 2" }),
          planned({ ...deploy("pending", ["test"]), key: "deploy 2" }),
        ],
        plans: () =>
          Effect.succeed({
            _tag: "Planned",
            plan: {
              version: 1,
              app: null,
              trust: "trusted",
              reuse: "all",
              schedules: [],
              steps: [
                planned({ ...test, key: "test 1" }),
                planned({ ...deploy("pending", ["test"]), key: "deploy 1" }),
              ],
            },
          }),
        defaultBranch: { head: revert, ancestors: [sha, before] },
        // The driven run is app-2, and app-1 deployed the revision before it.
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update runs set sha = ${before}, status = 'passed', finished_at = 2 where id = 'app-1'`;

          for (const name of ["test", "deploy"])
            yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, provenance, status)
              values (${taskKey(`${name} 1`, {}, null)}, 'app-1', ${name}, 'trusted', 'null', '{}', 2, 'default-branch', 'passed')`;
          yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy', 1)`;
          yield* sql`insert into counters (name, value) values ('run:app', 2)`;
        }),
        work: (name, _event, _gate, job) =>
          job.run.id === "app-2" && name === "test" ? Deferred.await(reverted) : Effect.void,
        meanwhile: Effect.gen(function* () {
          const runs = yield* Runs;
          const soon = { schedule: Schedule.spaced("10 millis") };
          yield* Effect.repeat(Rows.loadStep("app-2", "test"), {
            until: (row) => row?.status === "running",
            ...soon,
          });
          yield* runs.create({
            project: "app",
            event: { _tag: "Push", branch: "main" },
            sha: revert,
          });
          yield* Effect.repeat(Rows.loadRun("app-3"), {
            until: (row) => row?.status === "passed",
            ...soon,
          });
          newer = [(yield* Rows.loadStep("app-3", "deploy"))?.status, yield* facts(3)];
          // What the older run's lease asks as it would be granted.
          older = yield* Landing.begin({
            id: "app-2",
            project: "app",
            number: 2,
            sha,
            branch: "main",
            event: { _tag: "Push", branch: "main" },
            step: "deploy",
          });
          yield* Deferred.succeed(reverted, undefined);
        }).pipe(Effect.orDie),
      });

      expect(newer).toEqual(["reused", { began: "deploy", gave_way: null }]);
      expect(older).toBe("#3 of a newer revision began to deploy with deploy");
    }),
  );

  it.live("takes no earlier result for its deploy once a newer run began one", () =>
    Effect.gen(function* () {
      const { steps } = yield* drive({
        steps: [planned(deploy("pending"))],
        defaultBranch: { head: "3".repeat(40), ancestors: [sha] },
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, provenance, status)
            values (${taskKey("deploy", {}, null)}, 'app-1', 'deploy', 'trusted', 'null', '{}', 2, 'default-branch', 'passed')`;
          yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy', 1)`;
          yield* insertRun("app-3", {
            at: 3,
            branch: "main",
            sha: "3".repeat(40),
            status: "failed",
          });
          yield* sql`update runs set began = 'migrate', head = 1 where id = 'app-3'`;
        }),
      });

      // It asks for the lease instead, which refuses it; this harness has none.
      expect(steps.get("deploy")?.status).toBe("passed");
    }),
  );

  it.live("supersedes nothing when the forge told of an older push late", () =>
    Effect.gen(function* () {
      const late = "1".repeat(40);
      const planning = yield* Deferred.make<void>();
      const told = yield* Deferred.make<void>();
      let rows: unknown;

      const plan = {
        _tag: "Planned",
        plan: {
          version: 1,
          app: null,
          trust: "trusted",
          reuse: "all",
          schedules: [],
          steps: [planned(deploy("pending"))],
        },
      } as const;

      yield* drive({
        unplanned: true,
        steps: [planned(deploy("pending"))],
        defaultBranch: { head: sha, ancestors: [late] },
        plans: (job) =>
          job.run.id === "app-2"
            ? Deferred.succeed(planning, undefined).pipe(
                Effect.andThen(Deferred.await(told)),
                Effect.as(plan),
              )
            : Effect.succeed(plan),
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`insert into counters (name, value) values ('run:app', 2)`,
        ),
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* Deferred.await(planning);
          yield* (yield* Runs).create({
            project: "app",
            event: { _tag: "Push", branch: "main" },
            sha: late,
          });
          rows = yield* sql`select number, status = 'cancelled' as cancelled, head from runs
            where number > 1 order by number`;
          yield* Deferred.succeed(told, undefined);
        }).pipe(Effect.orDie),
      });

      expect(rows).toEqual([
        { number: 2, cancelled: 0, head: 1 },
        { number: 3, cancelled: 0, head: 0 },
      ]);
    }),
  );

  it.live("has its number before the forge says whether it is the head", () =>
    Effect.gen(function* () {
      let number: number | undefined;

      yield* drive({
        steps: [planned({ name: "test", status: "pending" })],
        seed: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`insert into counters (name, value) values ('run:app', 2)`,
        ),
        meanwhile: Effect.gen(function* () {
          const runs = yield* Runs;
          const event = { _tag: "Push", branch: "main" } as const;
          // Refused as it is checked, by when it had number 3.
          yield* Effect.exit(runs.create({ project: "app", event, sha: "a-ref" }));
          number = (yield* runs.create({ project: "app", event, sha })).number;
        }).pipe(Effect.orDie),
      });

      expect(number).toBe(4);
    }),
  );

  it.live("is known to have begun though a controller from before noted that only as a lease", () =>
    Effect.gen(function* () {
      const { read } = yield* drive({
        steps: [planned({ name: "test", status: "pending" })],
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertRun("app-3", { at: 3, branch: "main", status: "failed" });
          yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy', 3)`;
        }),
        read: facts(3),
      });

      expect(read).toEqual({ began: "deploy", gave_way: null });
    }),
  );

  it.live("from before is known as the head's once a restart finds it is", () =>
    Effect.gen(function* () {
      const { read } = yield* drive({
        steps: [planned({ name: "test", status: "pending" })],
        // What `catchUp` can't tell: a manual run may be of any revision.
        event: { _tag: "Manual", branch: "main", inputs: {} },
        headUnknown: true,
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select head from runs where id = 'app-2'`,
        ),
      });

      expect(read).toEqual([{ head: 1 }]);
    }),
  );

  it.live("isn't taken for the head's because its deploy took an earlier result", () =>
    Effect.gen(function* () {
      const { steps, read } = yield* drive({
        steps: [planned(deploy("pending"))],
        // A rerun from before an update, of what app-1 deployed.
        headUnknown: true,
        rerunOf: [],
        defaultBranch: { head: "3".repeat(40), ancestors: [sha] },
        seed: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, provenance, status)
            values (${taskKey("deploy", {}, null)}, 'app-1', 'deploy', 'trusted', 'null', '{}', 2, 'default-branch', 'passed')`;
          yield* sql`insert into lease_steps (project, step, run) values ('app', 'deploy', 1)`;
        }),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`select head, began from runs where id = 'app-2'`,
        ),
      });

      expect(steps.get("deploy")?.status).toBe("reused");
      expect(read).toEqual([{ head: null, began: "deploy" }]);
    }),
  );
});
