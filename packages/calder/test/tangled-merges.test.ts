import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Exec from "#/Exec.ts";
import { Pulls } from "#/controller/Forge.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { layer as merges, Merges } from "#/controller/Merges.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Tangled from "#/controller/tangled/Forge.ts";
import * as Knot from "#/controller/tangled/Knot.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as knots from "./knot.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const { satori, hauke, stranger, main } = knots;
const sha = (digit: string) => digit.repeat(40);

/**
 * Satori with the pull requests #2 and #3 of the branches `two` and `three`, whose runs passed, and a
 * repository of commits by their parents instead of git. `start` starts a controller's merge queue on the
 * test's database, which ends with its scope.
 */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const knot = knots.make();

  /** Each commit's parents. */
  const commits = new Map<string, ReadonlyArray<string>>([
    [sha("1"), []],
    [main, [sha("1")]],
    [sha("2"), [main]],
    [sha("3"), [main]],
  ]);

  const messages: Array<string> = [];

  const trains = new Map<
    string,
    { base: string; heads: Array<{ pr: number; sha: string; tip: string }> }
  >();

  /** What happens as the next push to `main` arrives: before the knot takes it, or before Calder knows it did. */
  const pushing: { before?: () => void; lost?: boolean; refused?: boolean } = {};

  const contains = (revision: string, commit: string): boolean =>
    revision === commit || (commits.get(revision) ?? []).some((p) => contains(p, commit));

  const commit = (parents: ReadonlyArray<string>) => {
    const made = commits.size.toString(16).padStart(40, "c");
    commits.set(made, parents);

    return made;
  };

  for (const [number, branch] of [
    [2, "two"],
    [3, "three"],
  ] as const) {
    const head = sha(String(number));
    knot.pushes(satori, branch, head);
    knot.opens(number, { title: { text: `Change ${branch}` } });
    knot.submits(hauke, number, { head, source: { repo: satori, branch } });
    yield* insertRun(`satori-${number}`, {
      at: number,
      branch,
      sha: head,
      event: JSON.stringify({
        _tag: "PullRequest",
        number,
        base: "main",
        head: branch,
        fork: false,
      }),
    });
    yield* sql`update runs set project = 'satori', pr = ${number}, status = 'passed' where id = ${`satori-${number}`}`;
  }

  const refuse = (why: string) =>
    Effect.fail(Exec.CommandFailed.make({ command: "git push", exitCode: 1, stderr: why }));

  const mirror = {
    path: () => "/mirror",
    fetch: () => Effect.void,
    hasPipeline: () => Effect.succeed(true),
    contains: (_project: string, revision: string, commit: string) =>
      Effect.sync(() => contains(revision, commit)),
    join: (_project: string, base: string, head: string, message: string) =>
      Effect.sync(() => {
        messages.push(message);

        return commit([base, head]);
      }),
    train: (_project: string, base: string, heads: ReadonlyArray<{ pr: number; sha: string }>) =>
      Effect.sync(() => {
        const members: Array<{ pr: number; sha: string; tip: string }> = [];

        for (const head of heads)
          members.push({ ...head, tip: commit([members.at(-1)?.tip ?? base, head.sha]) });
        const tip = members.at(-1)!.tip;
        trains.set(tip, { base, heads: members });

        return { sha: tip, conflicts: [] };
      }),
    trainOf: (_project: string, tip: string) => Effect.sync(() => trains.get(tip)!),
    push: (_project: string, pushed: string, ref: string, options?: { lease?: string }) =>
      Effect.suspend(() => {
        if (!ref.startsWith("refs/heads/")) return Effect.void;
        const branch = ref.slice("refs/heads/".length);
        const { before, lost, refused } = pushing;
        Object.assign(pushing, { before: undefined, lost: undefined, refused: undefined });
        before?.();
        const at = knot.tip(branch)!;

        if (refused === true) return refuse("remote: ssh tower.private refused");

        if (options?.lease === undefined ? !contains(pushed, at) : options.lease !== at)
          return refuse("stale info");
        knot.pushes(satori, branch, pushed);

        return lost === true ? refuse("the remote end hung up") : Effect.void;
      }),
  } as unknown as Mirror["Service"];

  const exits = (code: number) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });

  // `git merge-base --is-ancestor <a> <b>`
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];

      return exits(contains(args.at(-1)!, args.at(-2)!) ? 0 : 1);
    }),
  );

  const project = {
    name: "satori",
    repo: satori,
    defaultBranch: "main",
    targets: null,
    secrets: {},
  };

  const layer = Layer.fresh(
    merges.pipe(
      Layer.provideMerge(Tangled.pulls),
      Layer.provide(Tangled.hosting),
      Layer.provide(Knot.layer),
      Layer.provide([
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner),
        Layer.succeed(Projects)({
          get: () => project,
          all: () => [project],
        } as unknown as Projects["Service"]),
        Layer.succeed(Mirror)(mirror),
        Layer.succeed(Runs)({
          create: ({ event, sha }: { event: { ref: string }; sha: string }) =>
            sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status, created_at,
              trace_id, span_id) values ('satori-train', 'satori', 9, ${JSON.stringify(event)}, ${sha}, ${event.ref}, 't', 'h', 0, 'pr', 'running', 9, 't', 's')`.pipe(
              Effect.as({ id: "satori-train" }),
              Effect.orDie,
            ),
        } as unknown as Runs["Service"]),
        Layer.succeed(Jobs)({} as unknown as Jobs["Service"]),
        config(knots.withBot),
        knot.client,
      ]),
    ),
  );

  const start = Effect.map(Layer.build(layer), (services) => Effect.provide(Merges, services));
  const pulls = Effect.map(Layer.build(layer), (services) => Effect.provide(Pulls, services));

  const statuses = Effect.map(
    sql<{ pr: number; status: string }>`select pr, status from merges order by pr`,
    (rows) => rows.map(({ pr, status }) => `#${pr} ${status}`),
  );

  /** The next tick of the queue. */
  const tick = TestClock.adjust("30 seconds");

  return { knot, commits, messages, pushing, start, pulls, statuses, tick, commit };
});

/** Runs a controller until `use` is done, as a stop or a kill ends one. */
const controller = Effect.scoped;

describe("merging on Tangled", () => {
  it.effect("merges one pull request with a merge commit and completes its ticket", () =>
    Effect.gen(function* () {
      const { knot, commits, messages, start, statuses, tick } = yield* setup;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          yield* tick;
        }),
      );
      expect(commits.get(knot.tip("main")!)).toEqual([main, sha("2")]);
      expect(messages).toEqual(["Merge pull request 'Change two' (#2) from two into main"]);
      expect(knot.wrote).toEqual(["#2 completed"]);
      expect(knot.state(3)).toBe("open");
      expect(yield* statuses).toEqual(["#2 merged"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("lands a train and completes both tickets", () =>
    Effect.gen(function* () {
      const { knot, start, statuses, tick, commit, commits } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      // Both are behind their base.
      const base = commit([main]);
      knot.pushes(satori, "main", base);
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          yield* queue.request("satori", 3);
          yield* tick;
          // The tick only starts the train's making, which ends by the next.
          yield* tick;
          expect(knot.tip("main")).toBe(base);
          yield* sql`update runs set status = 'passed' where id = 'satori-train'`;
          yield* tick;
        }),
      );
      const [first, second] = commits.get(knot.tip("main")!)!;
      expect(second).toBe(sha("3"));
      expect(commits.get(first!)).toEqual([base, sha("2")]);
      expect(knot.wrote.filter((w) => w.endsWith("completed"))).toEqual([
        "#2 completed",
        "#3 completed",
      ]);
      expect(yield* statuses).toEqual(["#2 merged", "#3 merged"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("finishes a merge whose controller stopped between the push and the ticket", () =>
    Effect.gen(function* () {
      const { knot, messages, start, statuses, tick } = yield* setup;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          knot.failing.set("com.atproto.repo.putRecord", "down");
          yield* tick;
        }),
      );
      const merged = knot.tip("main");
      expect(merged).not.toBe(main);
      expect(knot.state(2)).toBe("open");
      expect(yield* statuses).toEqual(["#2 waiting"]);

      knot.failing.clear();
      yield* controller(Effect.andThen(start, tick));
      expect(knot.state(2)).toBe("completed");
      expect(knot.tip("main")).toBe(merged);
      expect(messages).toHaveLength(1);
      expect(knot.wrote).toEqual(["#2 completed"]);
      expect(yield* statuses).toEqual(["#2 merged"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("completes a ticket once when the answer to that got lost", () =>
    Effect.gen(function* () {
      const { knot, start, statuses, tick } = yield* setup;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          knot.failing.set("com.atproto.repo.putRecord", "after");
          yield* tick;
          yield* tick;
        }),
      );
      expect(knot.wrote).toEqual(["#2 completed"]);
      expect(yield* statuses).toEqual(["#2 merged"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("counts a push whose answer got lost as the merge it is", () =>
    Effect.gen(function* () {
      const { knot, messages, pushing, start, statuses, tick } = yield* setup;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          pushing.lost = true;
          yield* tick;
          // The next one finds the merge on the base.
          yield* tick;
        }),
      );
      expect(messages).toHaveLength(1);
      expect(knot.wrote).toEqual(["#2 completed"]);
      expect(yield* statuses).toEqual(["#2 merged"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "merges into a base that somebody set back as it is then, without what that took out",
    () =>
      Effect.gen(function* () {
        const { knot, commits, pushing, start, tick } = yield* setup;
        yield* controller(
          Effect.gen(function* () {
            const queue = yield* yield* start;
            yield* queue.request("satori", 2);
            pushing.before = () => knot.pushes(satori, "main", sha("1"));
            yield* tick;
            yield* tick;
          }),
        );
        expect(commits.get(knot.tip("main")!)).toEqual([sha("1"), sha("2")]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("looks again when the base moved just before the push, and says nothing", () =>
    Effect.gen(function* () {
      const { knot, pushing, start, statuses, tick, commit } = yield* setup;
      const other = commit([main]);
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          pushing.before = () => knot.pushes(satori, "main", other);
          yield* tick;
        }),
      );
      expect(knot.tip("main")).toBe(other);
      expect(knot.wrote).toEqual([]);
      expect(yield* statuses).toEqual(["#2 waiting"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("leaves a pull request open whose branch moved while Calder merged it", () =>
    Effect.gen(function* () {
      const { knot, pushing, start, tick } = yield* setup;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          pushing.before = () => knot.pushes(satori, "two", sha("4"));
          yield* tick;
        }),
      );
      expect(knot.tip("main")).not.toBe(main);
      expect(knot.state(2)).toBe("open");
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("says that a merge failed, but not why, where everybody reads it", () =>
    Effect.gen(function* () {
      const { knot, pushing, start, tick } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          pushing.refused = true;
          yield* tick;
        }),
      );
      expect(knot.wrote).toEqual([
        "comment on #2: Calder didn't merge this: Calder's app says why",
      ]);
      const [row] = yield* sql<{ message: string }>`select message from merges`;
      expect(row!.message).toContain("tower.private");
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("the last look before the push", () => {
  type Knot = ReturnType<typeof knots.make>;

  const source = { repo: satori, branch: "two" };

  it.effect.each<[string, (knot: Knot, moved: string) => void]>([
    [
      "a stranger submitted a round",
      (k) => k.submits(stranger, 2, { head: sha("2"), source, seconds: 61 }),
    ],
    ["it was closed", (k) => k.opens(2, { state: "closed" })],
    ["it has another base", (k) => k.opens(2, { targetBranch: "three" })],
    ["its branch moved", (k) => k.pushes(satori, "two", sha("4"))],
    ["its base moved", (k, moved) => k.pushes(satori, "main", moved)],
  ])("merges nothing when %s since the queue looked", ([, change]) =>
    controller(
      Effect.gen(function* () {
        const { knot, messages, pulls: forge, commit } = yield* setup;
        const pulls = yield* yield* forge;
        const pull = yield* pulls.get(satori, 2);
        change(knot, commit([main]));
        const tip = knot.tip("main");
        expect(yield* pulls.land(satori, pull)).toBe(false);
        expect(knot.tip("main")).toBe(tip);
        expect(messages).toEqual([]);
      }),
    ).pipe(Effect.provide(sqlite)),
  );
});

describe("a stranger", () => {
  const source = { repo: satori, branch: "two" };

  it.effect(
    "can't have a pull request merged, also one that names the repository's own branch",
    () =>
      Effect.gen(function* () {
        const { knot, start } = yield* setup;
        knot.submits(stranger, 2, { head: sha("2"), source, seconds: 61 });

        const refused = yield* controller(
          Effect.gen(function* () {
            const queue = yield* yield* start;

            return yield* Effect.flip(queue.request("satori", 2));
          }),
        );

        expect(refused.reason).toContain("neither the repository's owner nor a collaborator");
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("who opened the ticket can't send its merge to another base", () =>
    Effect.gen(function* () {
      const { knot, start, statuses, tick } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      knot.pushes(satori, "release", main);
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* sql`update runs set status = 'running' where pr = 2`;
          yield* queue.request("satori", 2);
          yield* tick;
          knot.opens(2, { targetBranch: "release" });
          yield* sql`update runs set status = 'passed' where pr = 2`;
          yield* tick;
          yield* tick;
        }),
      );
      expect([knot.tip("main"), knot.tip("release")]).toEqual([main, main]);
      expect(yield* statuses).toEqual(["#2 failed"]);
      expect(knot.wrote).toEqual([
        "comment on #2: Calder didn't merge this: Calder's app says why",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("who submits a round after the request stops the merge, a train's too", () =>
    Effect.gen(function* () {
      const { knot, start, tick, commit } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const base = commit([main]);
      knot.pushes(satori, "main", base);
      yield* controller(
        Effect.gen(function* () {
          const queue = yield* yield* start;
          yield* queue.request("satori", 2);
          yield* queue.request("satori", 3);
          yield* tick;
          yield* sql`update runs set status = 'passed' where id = 'satori-train'`;
          knot.submits(stranger, 2, { head: sha("2"), source, seconds: 61 });
          yield* tick;
        }),
      );
      expect(knot.tip("main")).toBe(base);
      expect(knot.wrote.filter((w) => w.endsWith("completed"))).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );
});
