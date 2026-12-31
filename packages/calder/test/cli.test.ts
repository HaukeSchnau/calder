import { describe, expect, it } from "@effect/vitest";
import { Domain } from "@calder-ci/api";
import { Event } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { spawnSync } from "node:child_process";
import * as Cli from "#/Cli.ts";

const queued: Domain.Run = {
  id: "calder-7",
  project: "calder",
  number: 7,
  event: { _tag: "Push", branch: "feature" },
  commit: {
    sha: "0123456789abcdef",
    changeId: null,
    title: "a change",
    author: "hauke",
    timestamp: 0,
  },
  title: null,
  trust: "trusted",
  status: "queued",
  createdAt: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
  traceId: null,
  counts: {},
};

/** The connection's opens, which the tests' controllers count as they answer. */
const connection = () => {
  const state = { opened: 0 };

  return { state, layer: Layer.succeed(Cli.Connections)({ opened: () => state.opened }) };
};

describe("calder plan --event", () => {
  it.effect("reads every form, with JSON inputs that contain colons", () =>
    Effect.gen(function* () {
      expect(yield* Cli.parseEvent("push")).toEqual(Event.push("main"));
      expect(yield* Cli.parseEvent("pr:12")).toEqual(Event.pullRequest({ number: 12 }));
      expect(yield* Cli.parseEvent("pr", "production")).toEqual(
        Event.pullRequest({ number: 1, base: "production" }),
      );
      expect(yield* Cli.parseEvent("schedule:0 3 * * *")).toEqual(Event.schedule("0 3 * * *"));
      expect(yield* Cli.parseEvent("check")).toEqual(Event.check({ ref: "calder/check/local" }));
      expect(yield* Cli.parseEvent(`manual:{"url":"https://example.com"}`)).toEqual(
        Event.manual({ url: "https://example.com" }),
      );
    }),
  );

  it.effect("rejects a mistyped event and lists the forms", () =>
    Effect.gen(function* () {
      for (const text of ["pus:main", "pr:abc", "schedule", "manual:main", "manual:[1]"]) {
        const error = yield* Effect.flip(Cli.parseEvent(text));
        expect(error.message).toContain(`--event ${text} is not an event`);
        expect(error.message).toContain("push[:<branch>]");
      }
    }),
  );
});

describe("calder with an unknown subcommand", () => {
  it("names the closest subcommand first", () => {
    expect(Cli.closest("stauts", ["trigger", "runs", "status", "logs"])[0]).toBe("status");
    expect(Cli.closest("run", ["trigger", "rerun", "runs"])[0]).toBe("runs");
  });
});

describe("following a run", () => {
  it.effect("ends with the reason when the run ended before the change feed started", () =>
    Effect.gen(function* () {
      const errored = {
        ...queued,
        status: "errored" as const,
        error: "no rule runs pushes to feature",
      };

      const client = {
        changes: () => Stream.never,
        run: () =>
          Effect.succeed({
            seq: 1,
            run: errored,
            steps: [],
            failingTests: [],
            retried: [],
            siblings: [],
          }),
      };

      const ended = yield* Cli.follow(client, queued);
      expect(ended.status).toBe("errored");
      expect(yield* TestConsole.logLines).toContain("errored: no rule runs pushes to feature");
    }).pipe(Effect.provide([TestConsole.layer, connection().layer])),
  );
});

describe("waiting for a run", () => {
  const step = (name: string, status: Domain.StepStatus, error: string | null = null) =>
    ({
      runId: queued.id,
      name,
      kind: "task",
      status,
      error: error === null ? null : { tag: "Failure", message: error, excerpt: "" },
    }) as Domain.StepRun;

  const detail = (run: Domain.Run, steps: ReadonlyArray<Domain.StepRun>, seq = 1) =>
    ({ seq, run, steps, failingTests: [], retried: [], siblings: [] }) as Domain.RunDetail;

  const running: Domain.Run = { ...queued, status: "running" };

  it.effect("ends at once when a newer run had replaced it, and says so", () =>
    Effect.gen(function* () {
      const replaced = {
        ...queued,
        status: "cancelled" as const,
        error: "superseded by #8",
      };

      const client = {
        changes: () => Stream.never,
        run: () => Effect.succeed(detail(replaced, [step("test", "cancelled")])),
      };

      expect(yield* Cli.wait(client, { run: "calder-7" })).toEqual({
        passed: false,
        line: "calder-7 cancelled: superseded by #8",
      });
    }).pipe(Effect.provide(connection().layer)),
  );

  it.effect("asks for the run once and names the steps that failed on the change feed", () =>
    Effect.gen(function* () {
      let asked = 0;

      const client = {
        changes: () =>
          Stream.fromIterable<Domain.Change>([
            { _tag: "StepChanged", seq: 2, step: step("lint", "failed"), failingTests: [] },
            {
              _tag: "StepChanged",
              seq: 3,
              step: { ...step("other", "failed"), runId: "calder-8" },
              failingTests: [],
            },
            { _tag: "RunChanged", seq: 4, run: { ...running, id: "calder-8", status: "passed" } },
            { _tag: "RunChanged", seq: 5, run: { ...running, status: "failed" } },
          ]).pipe(Stream.mapEffect((c) => Effect.sleep("1 second").pipe(Effect.as(c)))),
        run: () =>
          Effect.sync(() => {
            asked++;

            return detail(running, [step("lint", "running"), step("test", "passed")]);
          }),
      };

      const fiber = yield* Cli.wait(client, { run: "calder-7" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({ passed: false, line: "calder-7 failed: lint" });
      expect(asked).toBe(1);
    }).pipe(Effect.provide(connection().layer)),
  );

  it.effect("learns the steps once the plan is ready, when it started before", () =>
    Effect.gen(function* () {
      let asked = 0;

      const client = {
        changes: () =>
          Stream.fromEffect(Effect.sleep("1 second")).pipe(
            Stream.map((): Domain.Change => ({ _tag: "RunChanged", seq: 2, run: running })),
            Stream.concat(Stream.never),
          ),
        run: () =>
          Effect.sync(() =>
            ++asked === 1
              ? detail({ ...queued, status: "planning" }, [])
              : detail(running, [step("test", "pending")], 2),
          ),
      };

      const fiber = yield* Cli.wait(client, { run: "calder-7", step: "tset" }).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("1 second");
      expect(String(yield* Fiber.join(fiber))).toContain("has no step tset; try test");
      expect(asked).toBe(2);
    }).pipe(Effect.provide(connection().layer)),
  );

  it.effect("hears of the run's end before its steps, and still says how the step ended", () =>
    Effect.gen(function* () {
      const client = {
        changes: () =>
          Stream.concat(
            Stream.make<[Domain.Change]>({
              _tag: "RunChanged",
              seq: 2,
              run: { ...running, status: "failed" },
            }),
            Stream.never,
          ),
        run: () =>
          Effect.sleep("1 second").pipe(
            Effect.as(detail(running, [step("test", "passed"), step("lint", "failed")])),
          ),
      };

      const ends = yield* Effect.forkChild(
        Effect.all(
          [
            Cli.wait(client, { run: "calder-7", step: "test" }),
            Cli.wait(client, { run: "calder-7" }),
          ],
          { concurrency: 2 },
        ),
      );

      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(ends)).map((e) => e.line)).toEqual([
        "calder-7 test passed",
        "calder-7 failed: lint",
      ]);
    }).pipe(Effect.provide(connection().layer)),
  );

  it.effect("ends with a step while the run goes on, also over a dropped connection", () =>
    Effect.gen(function* () {
      let opened = 0;

      const client = {
        changes: () =>
          ++opened === 1
            ? Stream.fromEffect(Effect.sleep("1 second")).pipe(
                Stream.flatMap(() => Stream.fail(dropped)),
              )
            : Stream.never,
        // The restarted controller counts from 1 again.
        run: () =>
          Effect.sync(() =>
            opened === 1
              ? detail(running, [step("test", "running")], 90)
              : detail(running, [step("test", "reused"), step("deploy", "running")]),
          ),
      };

      const fiber = yield* Cli.wait(client, { run: "calder-7", step: "test" }).pipe(
        Effect.forkChild,
      );

      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({ passed: true, line: "calder-7 test reused" });

      const mistyped = yield* Effect.flip(Cli.wait(client, { run: "calder-7", step: "tset" }));
      expect(String(mistyped)).toContain("calder-7 has no step tset; try test");
    }).pipe(Effect.provide([TestConsole.layer, connection().layer])),
  );
});

describe("the steps a failed run names", () => {
  const step = (name: string, kind: Domain.StepKind, status: Domain.StepStatus) =>
    ({ name, kind, status }) as Domain.StepRun;

  it("are those that failed or died, not those blocked behind them", () => {
    expect(
      Cli.failedSteps([
        step("lint", "build", "failed"),
        step("qa", "task", "died"),
        step("deploy-mbp", "task", "blocked"),
        step("mbp", "build", "passed"),
        step("report", "output", "failed"),
      ]),
    ).toEqual(["lint", "qa"]);
  });
});

describe("calder status", () => {
  it("names where a running step's workers run and how long ago each last logged a line", () => {
    const now = 10_000_000;

    // infra-2416's mbp on 2026-11-27: a local build on srv-2, which looked lost while it waited on m1's auto-GC.
    const running = {
      kind: "build",
      status: "running",
      name: "mbp",
      queuedAt: now - 60_000,
      startedAt: now - 60_000,
      finishedAt: null,
      error: null,
      workers: [
        {
          job: "dd11110ebd63d712",
          agent: false,
          on: "srv-2",
          unit: "calder-job-pr@dd11110ebd63d712.service",
          shard: null,
          said: now - 41_000,
        },
      ],
    } as unknown as Domain.StepRun;

    const sharded = {
      ...running,
      name: "test",
      kind: "task",
      workers: [
        { job: "a1", agent: true, on: "tower", unit: null, shard: 1, said: now - 192_000 },
        { job: "b2", agent: false, on: "srv-2", unit: null, shard: 2, said: null },
      ],
    } as unknown as Domain.StepRun;

    expect(Cli.timings([running, sharded], now).map((row) => row.at(-1))).toEqual([
      "on srv-2 in calder-job-pr@dd11110ebd63d712.service, last line 41 s ago",
      "#1 on agent tower as job a1, last line 3m 12s ago; #2 on srv-2 in job b2, no line yet",
    ]);
  });

  it("says a step that passed ran more than once", () => {
    // A worker that exited on srv-2 without a result, whose second attempt passed (Runs `placed`).
    const retried = {
      kind: "task",
      status: "passed",
      name: "runtime-ios",
      queuedAt: 0,
      startedAt: 1_000,
      finishedAt: 61_000,
      error: null,
      attempts: 2,
    } as unknown as Domain.StepRun;

    expect(Cli.timings([retried], 100_000)[0]!.at(-1)).toBe("2 attempts; `calder logs` says why");
  });

  it("says why a build that passed isn't in the binary cache", () => {
    const unpublished = {
      kind: "build",
      status: "passed",
      name: "release",
      queuedAt: 0,
      startedAt: 1_000,
      finishedAt: 61_000,
      error: null,
      publishError: "error: No space left on device",
      attempts: 1,
    } as unknown as Domain.StepRun;

    expect(Cli.timings([unpublished], 100_000)[0]!.at(-1)).toBe(
      "not in the binary cache: error: No space left on device",
    );
  });
});

describe("calder merge", () => {
  const run = (id: string, status: string, waiting: Domain.QueueRun["waiting"] = null) => ({
    id,
    status,
    waiting,
  });

  const request = (
    pr: number,
    status: "waiting" | "updating" | "dropped",
    r: Domain.QueueRun,
    message: string | null = null,
  ) => ({
    project: "studienbuch",
    pr,
    status,
    message,
    requestedAt: pr,
    run: r,
  });

  const slot = run("studienbuch-2028", "running", { step: "check", reason: "a task slot" });

  const queue: Domain.MergeQueue = [
    {
      base: "main",
      hold: { _tag: "Update", pr: 200, run: slot },
      requests: [
        request(200, "updating", slot),
        request(198, "waiting", run("studienbuch-2020", "passed")),
        request(
          394,
          "dropped",
          run("studienbuch-2010", "passed"),
          "merging main conflicts in nix/pnpm-deps.json; push a merge or rebase, which queues it again",
        ),
      ],
    },
  ];

  it("says what a pull request waits behind, and lists the queue", () => {
    expect(Cli.position(queue, 198, 0)).toBe(
      "#198 waiting, 2 of 2 for main, behind #200 (updating: run studienbuch-2028 running, check waits for a task slot); its run studienbuch-2020 passed",
    );
    expect(Cli.position(queue, 200, 0)).toBe(
      "#200 updating, 1 of 2 for main, it holds main while its update runs; its run studienbuch-2028 running, check waits for a task slot",
    );
    expect(Cli.position(queue, 394, 0)).toBe(
      "#394 dropped: merging main conflicts in nix/pnpm-deps.json; push a merge or rebase, which queues it again",
    );
    expect(Cli.position(queue, 7, 0)).toBeNull();
    expect(Cli.mergeQueue(queue, 0)).toEqual([
      "main: waits for #200 (updating: run studienbuch-2028 running, check waits for a task slot)",
      "  1  #200  updating  run studienbuch-2028 running, check waits for a task slot",
      "  2  #198  waiting   run studienbuch-2020 passed",
      "  3  #394  dropped   merging main conflicts in nix/pnpm-deps.json; push a merge or rebase, which queues it again",
    ]);
  });

  it("says what Calder makes for a base and for how long, also of a controller that doesn't", () => {
    const making = (hold: Domain.MergeHold): Domain.MergeQueue => [
      { base: "main", hold, requests: [request(7, "waiting", run("app-7", "passed"))] },
    ];

    const train = making({
      _tag: "Making",
      since: 60_000,
      prs: [7, 8],
      update: false,
      step: "building packages.generated",
    });

    expect(Cli.mergeQueue(train, 250_000)[0]).toBe(
      "main: waits for Calder making a train of #7, #8 for 3m 10s, building packages.generated",
    );
    expect(Cli.position(train, 7, 250_000)).toBe(
      "#7 waiting, 1 of 1 for main, Calder making a train of #7, #8 for 3m 10s, building packages.generated; its run app-7 passed",
    );
    expect(
      Cli.position(making({ _tag: "Making", since: 60_000, prs: [9], update: true }), 7, 65_000),
    ).toBe(
      "#7 waiting, 1 of 1 for main, behind Calder making an update of #9 for 5 s; its run app-7 passed",
    );
    expect(Cli.mergeQueue(making({ _tag: "Making" }), 0)[0]).toBe(
      "main: waits for Calder making a train or an update",
    );
  });

  it("says what Calder last refused before where a request queued again waits, and how to hear back", () => {
    const watch = (pr: number) =>
      `Calder comments on #${pr} whenever it holds, drops or refuses it, and #${pr} reads merged once it lands: watch the pull request instead of running calder merge again`;

    const dropped = queue[0]!.requests[2]!;

    expect(Cli.requested("studienbuch", dropped, Cli.position(queue, 394, 0))).toEqual([
      "studienbuch #394 dropped: merging main conflicts in nix/pnpm-deps.json; push a merge or rebase, which queues it again",
    ]);
    expect(
      Cli.requested(
        "studienbuch",
        { ...request(198, "waiting", slot), refused: "Gitea refused the merge: not allowed" },
        Cli.position(queue, 198, 0),
      ),
    ).toEqual([
      "studienbuch #198 was out of the queue: Gitea refused the merge: not allowed",
      "studienbuch #198 waiting, 2 of 2 for main, behind #200 (updating: run studienbuch-2028 running, check waits for a task slot); its run studienbuch-2020 passed; Calder merges it once it is green and up to date",
      watch(198),
    ]);
    expect(Cli.requested("studienbuch", request(7, "waiting", slot), undefined)).toEqual([
      "studienbuch #7 waiting; Calder merges it once it is green and up to date (the controller didn't say where it waits)",
      watch(7),
    ]);
  });
});

describe("calder rerun", () => {
  const main = new URL("../src/main.ts", import.meta.url).pathname;
  it.skipIf(spawnSync("bun", ["--version"]).status !== 0)("takes a run without --force", () => {
    // Port 9 refuses the connection, after the arguments parsed.
    const ran = spawnSync("bun", [main, "rerun", "app-1", "--url", "http://127.0.0.1:9"], {
      encoding: "utf8",
      timeout: 60_000,
    });

    expect(`${ran.stdout}${ran.stderr}`).not.toContain("Missing required flag");
  });
});

describe("calder agent", () => {
  const main = new URL("../src/main.ts", import.meta.url).pathname;
  it.skipIf(spawnSync("bun", ["--version"]).status !== 0)(
    "takes its evaluation store from CALDER_EVALUATION_STORE, which an older Calder ignores",
    () => {
      const ran = spawnSync(
        "bun",
        [
          main,
          "agent",
          "--url",
          "http://127.0.0.1:9",
          "--token-file",
          "/nonexistent",
          "--name",
          "a",
          "--workspaces",
          "/tmp",
        ],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, CALDER_EVALUATION_STORE: "ssh-ng://store" },
        },
      );

      expect(`${ran.stdout}${ran.stderr}`).toContain("--evaluation-store needs --units");
    },
  );

  it.skipIf(spawnSync("bun", ["--version"]).status !== 0)(
    "refuses a headroom without what places its jobs, from CALDER_HEADROOM too",
    () => {
      const agent = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) => {
        const ran = spawnSync(
          "bun",
          [
            main,
            "agent",
            "--url",
            "http://127.0.0.1:9",
            "--token-file",
            "/nonexistent-token",
          ].concat(["--name", "a", "--workspaces", "/tmp", ...args]),
          { encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env } },
        );

        return `${ran.stdout}${ran.stderr}`;
      };

      expect(agent(["--headroom", "4294967296"])).toContain("places them by --reach or --memory");
      expect(agent([], { CALDER_HEADROOM: "4294967296" })).toContain(
        "places them by --reach or --memory",
      );
      expect(agent(["--reach", "6442450944"])).toContain(
        "--reach places jobs by the host's memory",
      );
      // A headroom of 0 would start uncapped units the controller doesn't admit by the host's memory.
      expect(agent(["--headroom", "0", "--memory", "4294967296"])).toContain(
        "--headroom is bytes above 0",
      );
      expect(agent(["--memory", "4294967296"], { CALDER_HEADROOM: "0" })).toContain(
        "--headroom is bytes above 0",
      );
      // With one of them, it starts, up to the token file it can't read.
      expect(agent(["--memory", "4294967296"], { CALDER_HEADROOM: "4294967296" })).toContain(
        "/nonexistent-token",
      );
    },
    // Six starts of the CLI, which took 16 s on a busy CI host.
    60_000,
  );
});

/** What the CLI gets when Caddy reloads in front of the controller. */
const dropped = RpcClientError.RpcClientError.make({
  reason: Socket.SocketCloseError.make({ code: 1001 }),
});

const entry = (index: number): Domain.LogEntry => ({
  step: "test",
  shard: null,
  stream: "stdout",
  level: "info",
  timestamp: 1000 + index,
  text: `line ${index}`,
  index,
});

describe("a follow whose connection drops", () => {
  it.effect("prints a step's lines on after it reconnects, each once", () => {
    const { state, layer } = connection();

    return Effect.gen(function* () {
      let calls = 0;
      const printed: Array<string> = [];

      const client = {
        // The controller sends its last lines again, then the ones that came meanwhile.
        logs: () => {
          state.opened++;

          return ++calls === 1
            ? Stream.concat(Stream.fromIterable([1, 2, 3].map(entry)), Stream.fail(dropped))
            : Stream.fromIterable([1, 2, 3, 4, 5].map(entry));
        },
      };

      const fiber = yield* Cli.logs(client, { runId: "app-1", step: "test", follow: true }, (l) =>
        Effect.sync(() => void printed.push(l.text)),
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(fiber);

      expect(printed).toEqual(["line 1", "line 2", "line 3", "line 4", "line 5"]);
      expect(yield* TestConsole.errorLines).toEqual([
        "calder: lost the controller (SocketCloseError: 1001), reconnecting",
      ]);
    }).pipe(Effect.provide([TestConsole.layer, layer]));
  });

  it.effect("follows a run until it ends", () => {
    const { layer } = connection();

    return Effect.gen(function* () {
      let calls = 0;
      const passed = { ...queued, status: "passed" as const };

      const client = {
        changes: () => (++calls === 1 ? Stream.fail(dropped) : Stream.never),
        // Queued as the first attempt sees it, passed by the time the second does.
        run: () =>
          Effect.sync(() => ({
            seq: 1,
            run: calls === 1 ? queued : passed,
            steps: [],
            failingTests: [],
            retried: [],
            siblings: [],
          })),
      };

      const fiber = yield* Cli.follow(client, queued).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      expect((yield* Fiber.join(fiber)).status).toBe("passed");
      expect(calls).toBe(2);
    }).pipe(Effect.provide([TestConsole.layer, layer]));
  });

  it.effect("counts the five minutes again from a drop after the connection opened", () => {
    const { state, layer } = connection();

    return Effect.gen(function* () {
      let calls = 0;

      // Away for 4 minutes 56 seconds, back for half a quiet second, away again, and back.
      const client = {
        logs: () => {
          calls++;

          if (calls === 149 || calls === 155) state.opened++;

          return calls === 149
            ? Stream.fromEffect(Effect.sleep("500 millis")).pipe(
                Stream.flatMap(() => Stream.fail(dropped)),
              )
            : calls < 155
              ? Stream.fail(dropped)
              : Stream.make(entry(1));
        },
      };

      const fiber = yield* Cli.logs(
        client,
        { runId: "app-1", follow: true },
        () => Effect.void,
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("6 minutes");
      expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
    }).pipe(Effect.provide([TestConsole.layer, layer]));
  });

  it.effect("gives up once the controller stayed away for five minutes", () => {
    const { layer } = connection();

    return Effect.gen(function* () {
      const client = { logs: () => Stream.fail(dropped) };

      const fiber = yield* Cli.logs(
        client,
        { runId: "app-1", follow: true },
        () => Effect.void,
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("6 minutes");
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    }).pipe(Effect.provide([TestConsole.layer, layer]));
  });
});

describe("a run's status for people", () => {
  const at = (hour: number, minute: number) => new Date(2026, 11, 11, hour, minute).getTime();
  const running: Domain.Run = { ...queued, status: "running" };
  const now = at(23, 10);

  it("names the steps that failed", () => {
    expect(Cli.runStatus({ ...queued, status: "failed" }, ["publish-kit"], now)).toBe(
      "failed: publish-kit",
    );
    expect(Cli.runStatus(running, [], now)).toBe("running");
  });

  it("says that a release check goes first while it hasn't ended", () => {
    const release: Domain.Run = {
      ...running,
      event: { _tag: "Check", ref: Domain.releaseRef, base: "main" },
    };

    expect(Cli.runStatus(release, [], now)).toBe("running (goes first)");
    expect(Cli.runStatus(release, ["test"], now)).toBe("running (goes first): test");
    expect(Cli.runStatus({ ...release, status: "passed", finishedAt: now }, [], now)).toBe(
      "passed",
    );
  });

  it("says which away hosts a run only waits for, since when, and how the rest went", () => {
    const away: Domain.Run = {
      ...running,
      away: [{ step: "deploy-mbp", host: "mbp", since: at(21, 30), left: true }],
    };

    expect(Cli.runStatus(away, [], now)).toBe(
      "running: waits for mbp (offline since 21:30); nothing else failed",
    );
    // One host's two deploys name it once.
    expect(
      Cli.runStatus(
        { ...away, away: [...away.away!, { ...away.away![0]!, step: "deploy-mbp-home" }] },
        [],
        now,
      ),
    ).toBe("running: waits for mbp (offline since 21:30); nothing else failed");
    expect(Cli.runStatus(away, ["publish-kit"], now)).toBe(
      "running: waits for mbp (offline since 21:30); publish-kit failed",
    );
    // Not seen since the controller started the day before.
    expect(
      Cli.runStatus(
        {
          ...running,
          away: [{ step: "deploy-mbp", host: "mbp", since: at(21, 30) - 86_400_000, left: false }],
        },
        [],
        now,
      ),
    ).toBe("running: waits for mbp (offline since at least 10 Dec 21:30); nothing else failed");
  });

  it("lists the agents on another build than the controller's", () => {
    const agent = {
      platform: "x86_64-linux",
      slots: 4,
      running: 1,
      connected: true,
      build: "old",
      compatibility: 1,
      current: true,
      switching: false,
      evaluator: false,
      evaluates: false,
      portableOnly: false,
      refusing: null,
      refusingBuilds: null,
      leftAt: null,
    };

    const agents = [
      { ...agent, name: "busy", switching: true },
      { ...agent, name: "next" },
      { ...agent, name: "same", build: "new" },
      { ...agent, name: "away", connected: false },
    ];

    expect(Cli.behindLines({ build: "new", agents })).toEqual([
      "busy runs Calder build old, the controller new; it takes no new jobs and switches once its own have ended",
      "next runs Calder build old, the controller new; it switches once it runs no job",
    ]);
    // A controller from before it said its build, and one in a checkout.
    expect(Cli.behindLines({ build: undefined, agents })).toEqual([]);
    expect(Cli.behindLines({ build: "dev", agents })).toEqual([]);
  });

  it("says what fills an agent, and that its host's stalls keep jobs from starting", () => {
    const line = {
      agent: "dev-hauke-tasks",
      live: true,
      free: 23.4 * 1024 ** 3,
      by: [{ what: "fleet-3933 evaluation", bytes: 5 * 1024 ** 3 }],
      waiting: [],
    };

    expect(Cli.reservationLine(line)).toBe(
      "dev-hauke-tasks's jobs: 23.4 GiB free on its host past its headroom, 5.0 GiB reserved by fleet-3933 evaluation 5.0 GiB",
    );
    expect(
      Cli.reservationLine({
        ...line,
        room: 1.2 * 1024 ** 3,
      }),
    ).toContain(
      "23.4 GiB free on its host past its headroom, 1.2 GiB of it for the next job, 5.0 GiB reserved",
    );
    expect(Cli.reservationLine({ ...line, room: -3 * 1024 ** 3 })).toContain(
      ", none of it for the next job,",
    );
    expect(
      Cli.reservationLine({
        ...line,
        slots: { taken: 0, of: 4 },
        evaluations: { taken: 1, of: 3 },
        stalls: true,
      }),
    ).toBe(
      "dev-hauke-tasks's jobs: 0 of 4 slots taken, 1 of 3 evaluations, 23.4 GiB free on its host past its headroom, 5.0 GiB reserved by fleet-3933 evaluation 5.0 GiB; starts no job beside others while its host stalls on memory",
    );
  });

  it("shows the agents a run's steps wait for", () => {
    const all = ["dev", "dev-hauke-tasks", "tower"].map((agent) => ({
      agent,
      live: true,
      free: 0,
      by: [],
      waiting: [],
    }));

    const shown = (...waits: ReadonlyArray<string>) => Cli.awaited(waits, all).map((r) => r.agent);

    expect(shown("a slot of dev-hauke-tasks or tower with room for its 3.8 GiB")).toEqual([
      "dev-hauke-tasks",
      "tower",
    ]);
    expect(shown("a slot of tower; waking dev")).toEqual(["tower"]);
    expect(shown("an agent with room to evaluate it")).toHaveLength(3);
    expect(
      shown("a task slot: none for it while an agent of x86_64-linux may take it"),
    ).toHaveLength(3);
    expect(["a task slot: 2 of 2 busy", "setup install", ""].filter(Cli.waitsForAgent)).toEqual([]);
  });
});
