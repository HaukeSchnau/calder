import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { mkdtempSync, rmSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import * as Evaluators from "#/Evaluators.ts";
import * as Agents from "#/controller/Agents.ts";
import * as Gate from "#/controller/Gate.ts";
import * as Jobs from "#/controller/Jobs.ts";
import { startUnit } from "#/controller/Jobs.ts";
import { agentToken } from "#/Keys.ts";
import type { AgentOrder, Job, JobEvent } from "#/Protocol.ts";
import { config } from "./config.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

// On a Calder host the test's user may not hand files to the pools' groups, which the controller does.
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof NodeFs>()),
  chownSync: () => {},
}));

const timedOut = {
  exitCode: 1,
  stderr:
    'Job for calder-job-pr@0a1b.service failed because a timeout was exceeded.\nSee "systemctl status calder-job-pr@0a1b.service" for details.\n',
};

const failed = {
  exitCode: 1,
  stderr:
    "Job for calder-job-pr@0a1b.service failed because the control process exited with error code.\n",
};

const started = { exitCode: 0, stderr: "" };

interface Answer {
  readonly answer: { readonly exitCode: number; readonly stderr: string };
  /** The unit's `Result` after this start. */
  readonly unit: string;
  /** How long this `systemctl start` takes. */
  readonly takes?: `${number} seconds`;
}

/** `systemctl start` answering with `answers` in turn, and what the job's log said meanwhile. */
const starting = (answers: Array<Answer>) => {
  const logs: Array<string> = [];
  let starts = 0;
  let result = "";

  const start = Effect.gen(function* () {
    starts += 1;
    const { answer, unit, takes } = answers.shift()!;

    if (takes !== undefined) yield* Effect.sleep(takes);
    result = unit;

    return answer;
  });

  return {
    logs,
    starts: () => starts,
    run: startUnit(
      start,
      Effect.sync(() => result),
      (text) => Effect.sync(() => void logs.push(text)),
    ),
  };
};

const timeout = { answer: timedOut, unit: "timeout" } satisfies Answer;
const reason = "a timeout was exceeded (result timeout, calder-job-pr@0a1b.service)";

describe("starting a worker's unit", () => {
  it.effect("starts it again after 15 s and 30 s when its start timed out, saying so", () =>
    Effect.gen(function* () {
      const { logs, starts, run } = starting([
        timeout,
        timeout,
        { answer: started, unit: "success" },
      ]);

      const fiber = yield* Effect.forkChild(run);
      yield* TestClock.adjust("14 seconds");
      expect(starts()).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(fiber)).toBeUndefined();
      expect(starts()).toBe(3);
      expect(logs).toEqual([
        `the worker didn't start: ${reason}; starting it again in 15 s`,
        `the worker didn't start: ${reason}; starting it again in 30 s`,
      ]);
    }),
  );

  it.effect("gives up after four timeouts, the cause first", () =>
    Effect.gen(function* () {
      const { starts, run } = starting([timeout, timeout, timeout, timeout]);
      const fiber = yield* Effect.forkChild(run);
      yield* TestClock.adjust("2 minutes");
      expect(yield* Fiber.join(fiber)).toBe(
        "a timeout was exceeded, tried 4 times (result timeout, calder-job-pr@0a1b.service)",
      );
      expect(starts()).toBe(4);
    }),
  );

  it.effect("doesn't start a unit again that failed otherwise, since it may have run", () =>
    Effect.gen(function* () {
      const { starts, run } = starting([
        { answer: failed, unit: "exit-code" },
        { answer: started, unit: "success" },
      ]);

      expect(yield* run).toBe(
        "the control process exited with error code (result exit-code, calder-job-pr@0a1b.service)",
      );
      expect(starts()).toBe(1);
    }),
  );

  it.effect(
    "says the host lacks the pool's unit, such as forks' on a host from before they had their own",
    () =>
      Effect.gen(function* () {
        // Without the unit the host also lacks its polkit grant, and systemd asks polkit first.
        const denied = {
          exitCode: 1,
          stderr:
            "Failed to start calder-job-fork@0a1b.service: Interactive authentication required.\n",
        };

        const { starts, run } = starting([{ answer: denied, unit: "" }]);
        expect(yield* run).toBe(
          "the host has no calder-job-fork@ unit the controller may start: Interactive authentication required",
        );
        expect(starts()).toBe(1);

        const refused = {
          exitCode: 1,
          stderr: "Failed to start calder-job-fork-large@0a1b.service: Access denied\n",
        };

        expect(yield* starting([{ answer: refused, unit: "" }]).run).toBe(
          "the host has no calder-job-fork-large@ unit the controller may start: Access denied",
        );
      }),
  );

  it.effect(
    "stops waiting when the job is cancelled, also where the job itself may not be interrupted",
    () =>
      Effect.gen(function* () {
        const { starts, run } = starting([timeout, { answer: started, unit: "success" }]);
        const fiber = yield* Effect.forkChild(Effect.uninterruptible(run));
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust("1 minute");
        expect(starts()).toBe(1);
      }),
  );

  it.effect("stops after a retry's start when the job was cancelled while the unit started", () =>
    Effect.gen(function* () {
      let ran = false;

      const { starts, run } = starting([
        timeout,
        { answer: started, unit: "success", takes: "5 seconds" },
      ]);

      const fiber = yield* Effect.forkChild(
        Effect.uninterruptible(run.pipe(Effect.andThen(Effect.sync(() => void (ran = true))))),
      );

      yield* TestClock.adjust("16 seconds");
      expect(starts()).toBe(2);
      const cancel = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(cancel);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(ran).toBe(false);
    }),
  );
});

/** Lets forked fibers and streams catch up. */
const ticks = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

/** Moves the test clock and lets what that woke run. */
const later = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(ticks));

/** The controller's Jobs with real Agents, whose jobs go to `tower`, an agent `connect` plays. */
const noProcesses = ChildProcessSpawner.make(() =>
  Effect.die(new Error("no process in this test")),
);

const controller = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = noProcesses,
  mode: "systemd" | "process" = "process",
  /** Writes the journal an earlier controller left, before this one reads it. */
  seed: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const runtimeDir = mkdtempSync(join(tmpdir(), "calder-jobs-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => rmSync(runtimeDir, { recursive: true, force: true })),
    );
    const agents = Agents.make("key", 1);

    const sql = yield* Layer.build(sqlite).pipe(
      Effect.map((context) => Context.get(context, SqlClient.SqlClient)),
    );

    yield* Effect.orDie(seed(sql));

    const jobs = yield* Layer.build(
      Jobs.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            config({
              runtimeDir,
              jobs: { mode, slots: { plans: 1, builds: 1, tasks: 1, actions: 1 } },
            }),
            Layer.succeed(Agents.Agents)(agents),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner),
            Layer.succeed(SqlClient.SqlClient)(sql),
          ),
        ),
      ),
    ).pipe(Effect.map((context) => Context.get(context, Jobs.Jobs)));

    /** Connects `tower`, which says it still runs the workers of `running`. */
    const connect = (running: ReadonlyArray<string> = [], slots = 1, memory?: number) =>
      Effect.gen(function* () {
        const orders: Array<AgentOrder> = [];

        const fiber = yield* agents
          .connect(
            { token: agentToken("key", "tower"), name: "tower" },
            {
              platform: "x86_64-linux",
              slots,
              running,
              build: "b1",
              compatibility: 1,
              ...(memory === undefined ? {} : { memory }),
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

    return { jobs, agents, connect, sql };
  });

const testServer = {
  _tag: "Step",
  run: { id: "t3code-1949", project: "t3code", trust: "trusted", system: "x86_64-linux" },
  step: "test-server",
  shard: null,
  secrets: {},
} as unknown as Job;

describe("a job on an agent", () => {
  it.effect(
    "gives back what its scope holds, such as a deploy lease, though its row can't go yet, and drops that later",
    () =>
      Effect.gen(function* () {
        const { jobs, connect, sql } = yield* controller();
        const tower = yield* connect();

        const job = yield* Effect.forkChild(
          jobs.run(testServer, {
            pool: "trusted",
            agent: true,
            adoptable: true,
            onEvent: () => Effect.void,
          }),
        );

        yield* later("1 second");
        const [started] = tower.orders;
        const scope = jobs.get(started?._tag === "Start" ? started.job : "")!.scope;
        let released = false;
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => (released = true)),
        );
        yield* Effect.orDie(
          sql`create trigger full before delete on jobs begin select raise(abort, 'full'); end`,
        );
        yield* Fiber.interrupt(job);
        expect(released).toBe(true);
        const left = Effect.map(Effect.orDie(sql`select id from jobs`), (rows) => rows.length);
        yield* later("1 minute");
        expect(yield* left).toBe(1);
        yield* Effect.orDie(sql`drop trigger full`);
        yield* later("10 seconds");
        expect(yield* left).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("counts as withdrawn by a supersede only once its row is gone", () =>
    Effect.gen(function* () {
      const { jobs, connect, sql } = yield* controller();
      yield* connect();
      const gate = Gate.make();

      yield* Effect.forkChild(
        jobs.run(testServer, {
          pool: "trusted",
          agent: true,
          adoptable: true,
          gate,
          onEvent: () => Effect.void,
        }),
      );
      yield* later("1 second");
      yield* Effect.orDie(
        sql`create trigger full before delete on jobs begin select raise(abort, 'full'); end`,
      );
      gate.stoppable();
      const withdrawal = yield* Effect.forkChild(gate.withdraw);
      yield* later("1 minute");
      expect(gate.pass()).toBe(false);
      expect(withdrawal.pollUnsafe()).toBeUndefined();
      yield* Effect.orDie(sql`drop trigger full`);
      yield* later("10 seconds");
      expect(withdrawal.pollUnsafe()).toEqual(Exit.void);
      expect(yield* Effect.orDie(sql`select id from jobs`)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // A cancel and a newer push both interrupt the jobs of the run. On 25 Dec each cancel left jobs that held an agent's
  // slots and memory until it connected again.
  it.effect.each([
    { how: "one after the other", slow: false },
    { how: "all at once", slow: false },
    { how: "all at once, while what they wait for is still being written", slow: true },
  ])("leaves nothing behind when its run ends while others wait, $how", ({ how, slow }) =>
    Effect.gen(function* () {
      const GiB = 1024 ** 3;
      const { jobs, agents, connect } = yield* controller();
      const tower = yield* connect([], 6, 16 * GiB);

      const run = (step: string, memory: number) =>
        Effect.forkChild(
          jobs.run({ ...testServer, step } as Job, {
            pool: "trusted",
            agent: true,
            memory: memory * GiB,
            onEvent: () => Effect.void,
            onWaiting: () =>
              slow && step !== "static"
                ? Effect.uninterruptible(Effect.sleep("1 second"))
                : Effect.void,
          }),
        ).pipe(Effect.tap(() => ticks));

      const other = yield* run("other", 8);

      // The first keeps the memory that the rest would fit into, and passes it on as it leaves.
      const cancelled = [yield* run("static", 12), yield* run("browser", 7), yield* run("lint", 1)];

      /** The agent answers each stop, also of a job it never heard of. */
      const answers = Effect.gen(function* () {
        yield* ticks;

        for (const o of tower.orders.splice(0))
          if (o._tag === "Stop")
            yield* agents.exited({ token: agentToken("key", "tower"), name: "tower" }, o.job, 143);
        yield* ticks;
      });

      const held = Effect.map(agents.reservations, ([r]) => ({
        slots: r!.slots.taken,
        steps: r!.jobs.map(({ job }) => {
          const spec = jobs.get(job)?.spec;

          return spec?._tag === "Step" ? spec.step : job;
        }),
      }));

      expect(yield* held).toEqual({ slots: 1, steps: ["other"] });

      const ends = yield* Effect.forkChild(
        how === "one after the other"
          ? Effect.forEach(cancelled, (fiber) => Effect.andThen(Fiber.interrupt(fiber), answers))
          : Effect.forEach(cancelled.toReversed(), Fiber.interrupt, { concurrency: "unbounded" }),
      );

      yield* later("2 seconds");
      yield* Fiber.join(ends);
      yield* answers;
      expect(yield* held).toEqual({ slots: 1, steps: ["other"] });
      const next = yield* run("next", 8);
      expect(yield* held).toEqual({ slots: 2, steps: ["other", "next"] });
      yield* Fiber.interrupt(next);
      yield* Fiber.interrupt(other);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "that runs on past its step's timeout and five minutes more is stopped and timed out, whatever its agent says",
    () =>
      Effect.gen(function* () {
        const { jobs, connect } = yield* controller();
        const logs: Array<string> = [];

        const onEvent = (event: JobEvent) =>
          Effect.sync(() => {
            if (event._tag === "Log") logs.push(event.text);
          });

        const job = yield* Effect.forkChild(
          jobs.run(testServer, { pool: "trusted", agent: true, onEvent, timeout: 45 * 60_000 }),
        );

        // It waits ten minutes for an agent, which doesn't count: the timeout starts once one takes it.
        yield* later("10 minutes");
        const tower = yield* connect();
        expect(tower.orders.map((o) => o._tag)).toEqual(["Start"]);

        // Its worker stopped saying anything, and its agent never reports that it ended.
        yield* later("49 minutes");
        expect(job.pollUnsafe()).toBeUndefined();
        yield* later("1 minute");

        const { result } = yield* Fiber.join(job);

        expect(result).toMatchObject({
          _tag: "Failed",
          tag: "TimedOut",
          message:
            "timed out after 45m: its worker hadn't ended 5m after that, so the controller stops it",
        });
        expect(tower.orders.map((o) => o._tag)).toEqual(["Start", "Stop"]);
        expect(logs.at(-1)).toBe(
          "the worker hadn't ended 5m after the step's timeout of 45m, so the controller stops it",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "whose agent is away at its timeout ends at once, and the agent gets the stop once it is back",
    () =>
      Effect.gen(function* () {
        const { jobs, connect } = yield* controller();
        const logs: Array<string> = [];

        const onEvent = (event: JobEvent) =>
          Effect.sync(() => {
            if (event._tag === "Log") logs.push(event.text);
          });

        const tower = yield* connect();

        const job = yield* Effect.forkChild(
          jobs.run(testServer, { pool: "trusted", agent: true, onEvent, timeout: 60_000 }),
        );

        yield* ticks;
        // Away for less than the 5 minutes after which its jobs count as lost.
        yield* later("3 minutes");
        yield* Fiber.interrupt(tower.fiber);
        yield* later("3 minutes");

        expect((yield* Fiber.join(job)).result).toMatchObject({ _tag: "Failed", tag: "TimedOut" });
        expect(logs.at(-1)).toBe("the controller couldn't stop the worker, which may still run");

        // Its worker ran on while the agent was away.
        const back = yield* connect([(tower.orders[0] as { readonly job: string }).job]);
        expect(back.orders.map((o) => o._tag)).toEqual(["Stop"]);
      }).pipe(Effect.scoped),
  );

  it.effect("that ends within its step's timeout ends as its worker says", () =>
    Effect.gen(function* () {
      const { jobs, agents, connect } = yield* controller();
      const tower = yield* connect();

      const job = yield* Effect.forkChild(
        jobs.run(testServer, {
          pool: "trusted",
          agent: true,
          onEvent: () => Effect.void,
          timeout: 45 * 60_000,
        }),
      );

      yield* later("40 minutes");
      const [start] = tower.orders;
      // A worker that exits without a result: Jobs reports it lost, a second after.
      yield* agents.exited(
        { token: agentToken("key", "tower"), name: "tower" },
        (start as { job: string }).job,
        1,
      );
      yield* later("1 second");

      expect((yield* Fiber.join(job)).result).toEqual({
        _tag: "Lost",
        message: "the worker exited with 1 on the agent without a result",
      });
      yield* later("1 hour");
      expect(tower.orders.map((o) => o._tag)).toEqual(["Start"]);
    }).pipe(Effect.scoped),
  );

  // Its worker, away meanwhile, asks to pass its point of no return only once a newer run holds the lease.
  it.effect("takes no more calls once it lets go of what it holds, such as its deploy lease", () =>
    Effect.gen(function* () {
      const { jobs, connect } = yield* controller();
      const tower = yield* connect();

      const job = yield* Effect.forkChild(
        jobs.run(testServer, { pool: "trusted", agent: true, onEvent: () => Effect.void }),
      );

      yield* ticks;
      const start = tower.orders[0] as Extract<AgentOrder, { _tag: "Start" }>;
      let authorized: boolean | undefined;

      yield* Scope.addFinalizer(
        jobs.get(start.job)!.scope,
        Effect.exit(Effect.suspend(() => jobs.authorize(start.job, start.token))).pipe(
          Effect.map((exit) => void (authorized = Exit.isSuccess(exit))),
        ),
      );

      yield* Fiber.interrupt(job);
      expect(authorized).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "works in the slot its agent has free, which its journaled spec names before its worker reads it",
    () =>
      Effect.gen(function* () {
        const { jobs, connect, sql } = yield* controller();
        const tower = yield* connect();

        yield* Effect.forkChild(
          jobs.run({ ...testServer, workspace: null } as Job, {
            pool: "trusted",
            agent: true,
            adoptable: true,
            workspaces: "trusted/t3code",
            onEvent: () => Effect.void,
          }),
        );
        yield* ticks;

        const start = tower.orders[0] as Extract<AgentOrder, { _tag: "Start" }>;
        expect(jobs.get(start.job)?.spec).toMatchObject({ workspace: "trusted/t3code/slot-0" });

        const [row] = yield* sql<{ spec: string; placed: string }>`select spec, placed from jobs`;
        expect(JSON.parse(row!.spec)).toMatchObject({ workspace: "trusted/t3code/slot-0" });
        expect(JSON.parse(row!.placed)).toMatchObject({ agent: "tower" });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves the slot of a worker an earlier controller placed, which its spec names, to that worker",
    () =>
      Effect.gen(function* () {
        const earlier = { ...testServer, workspace: "trusted/t3code/slot-0" };

        const placed = {
          agent: "tower",
          at: 1,
          deploy: false,
          build: false,
          background: false,
          evaluation: false,
          reserves: 0,
        };

        const { jobs, connect } = yield* controller(
          noProcesses,
          "process",
          (sql) => sql`insert into jobs (id, token_hash, pool, spec, created_at, remote, placed)
            values ('earlier', 'hash', 'trusted', ${JSON.stringify(earlier)}, 1, 1, ${JSON.stringify(placed)})`,
        );

        const tower = yield* connect(["earlier"], 2);

        yield* Effect.forkChild(
          jobs.run({ ...testServer, workspace: null } as Job, {
            pool: "trusted",
            agent: true,
            workspaces: "trusted/t3code",
            onEvent: () => Effect.void,
          }),
        );
        yield* ticks;

        const start = tower.orders[0] as Extract<AgentOrder, { _tag: "Start" }>;
        expect(jobs.get(start.job)?.spec).toMatchObject({ workspace: "trusted/t3code/slot-1" });
      }).pipe(Effect.scoped),
  );
});

/**
 * systemd as srv-2's controller met it on a bad day: units start and keep running, `systemctl show` of a
 * unit's cgroup never answers, and `systemctl stop` fails.
 */
const stuckSystemd = ChildProcessSpawner.make((command) => {
  const args = ChildProcess.isStandardCommand(command) ? command.args : [];
  const hangs = args.includes("ControlGroup");
  const stdout = args.includes("ActiveState") ? "ActiveState=active\nResult=success\n" : "";

  return Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: hangs
        ? Effect.never
        : Effect.succeed(ChildProcessSpawner.ExitCode(args[0] === "stop" ? 1 : 0)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: hangs ? Stream.never : Stream.make(new TextEncoder().encode(stdout)),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    }),
  );
});

describe("a local job", () => {
  it.effect(
    "past its step's timeout ends, though systemd neither answers about its unit nor stops it",
    () =>
      Effect.gen(function* () {
        const { jobs } = yield* controller(stuckSystemd, "systemd");
        const logs: Array<string> = [];

        const onEvent = (event: JobEvent) =>
          Effect.sync(() => {
            if (event._tag === "Log") logs.push(event.text);
          });

        const job = yield* Effect.forkChild(
          jobs.run(testServer, { pool: "pr", onEvent, timeout: 60_000 }),
        );

        yield* later("6 minutes");
        expect(job.pollUnsafe()).toBeUndefined();
        // The last sample of its cgroup gives up after 10 s.
        yield* later("10 seconds");

        expect((yield* Fiber.join(job)).result).toMatchObject({ _tag: "Failed", tag: "TimedOut" });
        expect(logs).toEqual([
          "the worker hadn't ended 5m after the step's timeout of 1m, so the controller stops it",
          "the controller couldn't stop the worker, which may still run",
        ]);
      }).pipe(Effect.scoped),
  );
});

interface Output {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What `systemctl show -p ActiveState -p Result` answered on a real host, systemd 262. */
const shown = {
  running: { exitCode: 0, stdout: "ActiveState=active\nResult=success\n", stderr: "" },
  stopping: { exitCode: 0, stdout: "ActiveState=deactivating\nResult=success\n", stderr: "" },
  exited: { exitCode: 0, stdout: "ActiveState=failed\nResult=exit-code\n", stderr: "" },
  killed: { exitCode: 0, stdout: "ActiveState=failed\nResult=oom-kill\n", stderr: "" },
  // systemd reports a unit it doesn't know as one that stopped.
  missing: { exitCode: 0, stdout: "ActiveState=inactive\nResult=success\n", stderr: "" },
  // A bus that took the connection and never answered.
  noAnswer: {
    exitCode: 1,
    stdout: "",
    stderr: "Failed to get properties: Transport endpoint is not connected\n",
  },
  empty: { exitCode: 0, stdout: "", stderr: "" },
} satisfies Record<string, Output>;

/**
 * systemd whose `systemctl show` of a worker's unit answers what `at` gives for the ms since the unit
 * started. Remembers when the controller stopped the unit.
 */
const scriptedSystemd = (at: (elapsed: number) => Output) => {
  const stops: Array<number> = [];
  let startedAt = 0;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      const now = yield* Clock.currentTimeMillis;

      if (args[0] === "start") startedAt = now;

      if (args[0] === "stop") stops.push(now - startedAt);

      const output =
        args[0] === "show" && args.includes("ActiveState")
          ? at(now - startedAt)
          : { exitCode: 0, stdout: "", stderr: "" };

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(output.stdout)),
        stderr: Stream.make(new TextEncoder().encode(output.stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { spawner, stops };
};

describe("a local job whose unit systemd reports", () => {
  const running = (systemd: ReturnType<typeof scriptedSystemd>) =>
    Effect.gen(function* () {
      const { jobs } = yield* controller(systemd.spawner, "systemd");

      return yield* Effect.forkChild(
        jobs.run(testServer, { pool: "pr", onEvent: () => Effect.void }),
      );
    });

  it.effect(
    "runs on while systemd can't say how its unit is, and ends once systemd says it stopped",
    () =>
      Effect.gen(function* () {
        // srv-2 under load 60 to 140: most probes fail, some get through, then the worker exits.
        const failures = [shown.noAnswer, shown.empty, shown.running];

        const systemd = scriptedSystemd((elapsed) =>
          elapsed < 4_000
            ? shown.running
            : elapsed < 180_000
              ? failures[Math.floor(elapsed / 2_000) % failures.length]!
              : elapsed < 190_000
                ? shown.stopping
                : shown.exited,
        );

        const job = yield* running(systemd);

        yield* later("3 minutes");
        expect(job.pollUnsafe()).toBeUndefined();
        // A unit that stops is still alive.
        yield* later("8 seconds");
        expect(job.pollUnsafe()).toBeUndefined();
        yield* later("10 seconds");

        expect((yield* Fiber.join(job)).result).toEqual({
          _tag: "Died",
          message: "the worker exited without a result (exit-code)",
          exited: true,
        });
        expect(systemd.stops).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("ends as killed once the kernel killed it for memory and all of its unit ended", () =>
    Effect.gen(function* () {
      const systemd = scriptedSystemd((elapsed) =>
        elapsed < 10_000 ? shown.running : elapsed < 40_000 ? shown.stopping : shown.killed,
      );

      const job = yield* running(systemd);
      // Its other processes get up to 30 s to stop, and until then nothing may take its place.
      yield* later("35 seconds");
      expect(job.pollUnsafe()).toBeUndefined();
      yield* later("10 seconds");

      expect((yield* Fiber.join(job)).result).toEqual({
        _tag: "Died",
        message: "the worker ran out of memory and was killed",
        killed: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends once systemd no longer knows its unit", () =>
    Effect.gen(function* () {
      const systemd = scriptedSystemd((elapsed) =>
        elapsed < 10_000 ? shown.running : shown.missing,
      );

      const job = yield* running(systemd);
      yield* later("15 seconds");

      expect((yield* Fiber.join(job)).result).toEqual({
        _tag: "Died",
        message: "the worker exited without a result (success)",
        exited: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "runs on however long systemd can't say how its unit is, and is never stopped for it",
    () =>
      Effect.gen(function* () {
        const systemd = scriptedSystemd((elapsed) =>
          elapsed < 4_000 ? shown.running : elapsed < 3_600_000 ? shown.noAnswer : shown.exited,
        );

        const job = yield* running(systemd);

        yield* later("59 minutes");
        expect(job.pollUnsafe()).toBeUndefined();
        yield* later("2 minutes");

        expect((yield* Fiber.join(job)).result).toMatchObject({ _tag: "Died", exited: true });
        expect(systemd.stops).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe("a plan's worker that ended while no controller ran", () => {
  /** What the next controller makes of its journal row, once systemd says `unit` of its unit. */
  const adopted = (unit: Output) =>
    Effect.gen(function* () {
      const plan = { _tag: "Plan", run: { id: "app-2", project: "app" }, earlier: null };

      const { jobs } = yield* controller(
        scriptedSystemd(() => unit).spawner,
        "systemd",
        (sql) => sql`insert into jobs (id, token_hash, pool, spec, created_at)
          values ('plan', 'hash', 'pr', ${JSON.stringify(plan)}, 1)`,
      );

      return jobs;
    });

  it.effect.each([
    [shown.killed, { message: "the worker ran out of memory and was killed", killed: true }],
    [shown.exited, { message: "the worker exited without a result (exit-code)", exited: true }],
  ] as const)("hands its run how it died: %j", ([unit, died]) =>
    Effect.gen(function* () {
      const jobs = yield* adopted(unit);
      expect(jobs.adopted()).toMatchObject([{ id: "plan", finished: true }]);

      const reattached = yield* Effect.forkChild(jobs.reattach("plan", () => Effect.void));
      yield* later("15 seconds");

      expect((yield* Fiber.join(reattached)).result).toEqual({ _tag: "Died", ...died });
      expect(jobs.adopted()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts over when its unit ended well or is unknown, as after a reboot", () =>
    Effect.gen(function* () {
      expect((yield* adopted(shown.missing)).adopted()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("a local background job of the default branch", () => {
  it.effect("starts in its pool's background unit", () =>
    Effect.gen(function* () {
      const units: Array<string> = [];

      // systemd that refuses every start, after the unit it was asked for is known.
      const refusing = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];

        if (args[0] === "start") units.push(args[1]!);

        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(args[0] === "start" ? 1 : 0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.make(new TextEncoder().encode("Access denied\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        );
      });

      const { jobs } = yield* controller(refusing, "systemd");
      yield* jobs.run(testServer, {
        pool: "default-branch",
        background: true,
        onEvent: () => Effect.void,
      });
      yield* jobs.run(testServer, { pool: "default-branch", onEvent: () => Effect.void });

      expect(units.map((u) => u.replace(/@.*/, "@"))).toEqual([
        "calder-job-default-branch-background@",
        "calder-job-default-branch@",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("a job that waits for an agent that holds it whole", () => {
  const GiB = 1024 ** 3;

  it.effect(
    "goes to a busy portable-only agent of another system once it has room, not to a free smaller one",
    () =>
      Effect.gen(function* () {
        const { jobs, agents } = yield* controller();

        // srv-2's `static` waits for dev-hauke-tasks (Runs `place`), which takes only other systems' tasks.
        const agent = (name: string, info: Partial<Parameters<typeof agents.connect>[1]>) =>
          Effect.gen(function* () {
            const orders: Array<AgentOrder> = [];

            yield* agents
              .connect(
                { token: agentToken("key", name), name },
                {
                  platform: "x86_64-linux",
                  slots: 1,
                  running: [],
                  build: "b1",
                  compatibility: 1,
                  ...info,
                },
                0,
              )
              .pipe(
                Stream.runForEach((order) => Effect.sync(() => orders.push(order))),
                Effect.forkChild,
              );
            yield* ticks;

            return orders;
          });

        const tasks = yield* agent("dev-hauke-tasks", {
          platform: "aarch64-linux",
          portableOnly: true,
          memory: 7.5 * GiB,
          running: ["old"],
        });

        const tower = yield* agent("tower", { memory: 4.5 * GiB });

        yield* Effect.forkChild(
          jobs.run(testServer, {
            pool: "trusted",
            agent: true,
            systems: ["aarch64-linux"],
            memory: 6 * GiB,
            onEvent: () => Effect.void,
          }),
        );
        yield* ticks;
        expect(tower).toEqual([]);

        // The worker it ran before the controller knew it ends, and the job takes its room.
        yield* agents.exited(
          { token: agentToken("key", "dev-hauke-tasks"), name: "dev-hauke-tasks" },
          "old",
          0,
        );
        yield* ticks;
        expect(tasks.map((o) => o._tag)).toEqual(["Stop", "Start"]);
        expect(tower).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe("a job of a platform whose only free agent takes other systems' tasks", () => {
  it.effect("goes there without a secret, and waits with one", () =>
    Effect.gen(function* () {
      const { jobs, agents } = yield* controller();
      const orders: Array<AgentOrder> = [];

      yield* agents
        .connect(
          { token: agentToken("key", "dev-hauke-tasks"), name: "dev-hauke-tasks" },
          {
            platform: "x86_64-linux",
            slots: 2,
            running: [],
            build: "b1",
            compatibility: 1,
            portableOnly: true,
          },
          0,
        )
        .pipe(
          Stream.runForEach((order) => Effect.sync(() => orders.push(order))),
          Effect.forkChild,
        );

      yield* ticks;

      const run = (step: string, secrets: Record<string, string>) =>
        Effect.forkChild(
          jobs.run({ ...testServer, step, secrets } as Job, {
            pool: "trusted",
            agent: true,
            platform: "x86_64-linux",
            onEvent: () => Effect.void,
          }),
        ).pipe(Effect.andThen(ticks));

      yield* run("play", { "play-upload-keystore": "key" });
      expect(orders).toEqual([]);
      yield* run("ota-export", {});
      const started = orders.flatMap((o) => (o._tag === "Start" ? [jobs.get(o.job)?.spec] : []));
      expect(started).toMatchObject([{ step: "ota-export" }]);
    }).pipe(Effect.scoped),
  );
});

describe("a build evaluation on an evaluator agent of another platform", () => {
  it.effect(
    "keeps the controller's system, under whose evaluation context the controller's plans look its records up, and learns its memory",
    () =>
      Effect.gen(function* () {
        const { jobs, agents } = yield* controller();
        const orders: Array<AgentOrder> = [];

        yield* agents
          .connect(
            { token: agentToken("key", "dev-hauke"), name: "dev-hauke" },
            {
              platform: "x86_64-linux",
              slots: 1,
              running: [],
              build: "b1",
              compatibility: 1,
              evaluator: true,
              memory: 12 * 1024 ** 3,
            },
            0,
          )
          .pipe(
            Stream.runForEach((order) => Effect.sync(() => orders.push(order))),
            Effect.forkChild,
          );

        yield* ticks;

        const evaluation = {
          ...testServer,
          run: { ...(testServer as { run: object }).run, system: "aarch64-linux" },
          evaluate: {
            builds: ["a", "b", "c", "d"].map((name) => ({ name, attr: name })),
            planned: [],
          },
        } as unknown as Job;

        yield* Effect.forkChild(
          jobs.run(evaluation, {
            pool: "trusted",
            evaluation: true,
            memory: 1024 ** 3,
            onEvent: () => Effect.void,
          }),
        );
        yield* ticks;

        const [start] = orders;
        expect(start?._tag).toBe("Start");
        const spec = jobs.get((start as { job: string }).job)?.spec;
        expect(spec?._tag === "Step" && spec.run.system).toBe("aarch64-linux");
        // Room for two evaluators, which its worker shares out.
        expect(spec?._tag === "Step" && spec.evaluate?.memory).toBe(2 * Evaluators.memory);
      }).pipe(Effect.scoped),
  );
});
