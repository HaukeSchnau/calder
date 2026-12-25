import { describe, expect, it } from "@effect/vitest";
import type { Domain } from "@calder-ci/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { Closes } from "#/controller/Closes.ts";
import { Hosting, Pulls } from "#/controller/Forge.ts";
import * as Intake from "#/controller/Intake.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Projects from "#/controller/Projects.ts";
import * as Tangled from "#/controller/tangled/Forge.ts";
import * as Knot from "#/controller/tangled/Knot.ts";
import * as Watch from "#/controller/tangled/Watch.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as knots from "./knot.ts";
import { layer as database } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const { satori, hauke, stranger, main, tangled } = knots;
const fork = "did:plc:forkforkforkforkforkfork";
const sha = (digit: string) => digit.repeat(40);

/**
 * The watch over a knot, with Calder's own projects, intake and Tangled adapter, git and the runs faked: every
 * revision has a pipeline, and `started` lists the runs that asked for one.
 */
const follow = (knot: ReturnType<typeof knots.make>, options: Parameters<typeof config>[0] = {}) =>
  Effect.gen(function* () {
    const started: Array<string> = [];

    const ensure = ({
      project,
      event,
      sha,
    }: {
      project: string;
      event: Domain.Event;
      sha: string;
    }) =>
      Effect.sync(() => {
        const what =
          event._tag === "Push"
            ? `push ${event.branch}`
            : event._tag === "PullRequest"
              ? `#${event.number}${event.fork === true ? " of a fork" : ""}`
              : event._tag;

        const run = `${project}: ${what} at ${sha.slice(0, 4)}`;

        // As the journal does, one run per event and commit.
        if (!started.includes(run)) started.push(run);
      });

    const services = yield* Layer.build(
      Intake.layer.pipe(
        Layer.provideMerge(Layer.fresh(Tangled.pulls)),
        Layer.provideMerge(
          Layer.succeed(Mirror)({
            fetch: () => Effect.void,
            hasPipeline: () => Effect.succeed(true),
            mergeBase: () => Effect.succeed(main),
            branches: () => Effect.succeed(null),
          } as unknown as Mirror["Service"]),
        ),
        Layer.provide([
          Layer.succeed(Runs)({ ensure } as unknown as Runs["Service"]),
          Layer.succeed(Closes)({ close: () => Effect.void, catchUp: () => Effect.void }),
        ]),
        Layer.provideMerge(Projects.layer),
        Layer.provideMerge(Layer.fresh(Tangled.hosting)),
        Layer.provideMerge(Layer.fresh(Knot.layer)),
        Layer.provideMerge(config({ tangled, ...options })),
        Layer.provide(knot.client),
      ),
    );

    const { poll } = yield* Watch.make.pipe(Effect.provide(services));
    const settled = Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
    // The startup scan enrolls what already carries a pipeline.
    yield* settled;

    return {
      started,
      pulls: Effect.provide(Pulls, services),
      projects: Effect.map(Effect.provide(Projects.Projects, services), (p) =>
        p.all().map(({ name, repo }) => `${name} ${repo}`),
      ),
      /** The runs that one poll starts, sorted, since those of one look start at once. */
      poll: Effect.gen(function* () {
        const before = started.length;
        yield* poll;
        yield* settled;

        return started.slice(before).toSorted();
      }),
    };
  });

/** Satori as Calder serves it: it names Calder's spindle, and its `main` carries a pipeline. */
const served = () => {
  const knot = knots.make();
  knot.settle(satori, { spindle: tangled.spindle });
  knot.carries(satori, "main");

  return knot;
};

describe("following the knot", () => {
  it.effect("starts a run for each branch and pull request that moved, once", () =>
    Effect.gen(function* () {
      const knot = served();
      const watch = yield* follow(knot);
      expect(yield* watch.poll).toEqual([`satori: push main at ${main.slice(0, 4)}`]);
      expect(yield* watch.poll).toEqual([]);

      knot.pushes(satori, "topic", sha("a"));
      expect(yield* watch.poll).toEqual(["satori: push topic at aaaa"]);

      knot.opens(2);
      knot.submits(hauke, 2, { head: sha("a"), source: { repo: satori, branch: "topic" } });
      expect(yield* watch.poll).toEqual(["satori: #2 at aaaa"]);

      knot.pushes(satori, "main", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: push main at bbbb"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("asks only for the revisions while nothing moved", () =>
    Effect.gen(function* () {
      const knot = served();
      const watch = yield* follow(knot);
      yield* watch.poll;
      knot.asked.splice(0);
      yield* watch.poll;
      expect(knot.asked).toEqual(["com.atproto.sync.listRepos"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("enrolls a repository with the push that brings its pipeline", () =>
    Effect.gen(function* () {
      const knot = knots.make();
      const watch = yield* follow(knot);
      expect(yield* watch.poll).toEqual([]);
      knot.settle(satori, { spindle: tangled.spindle });
      expect(yield* watch.poll).toEqual([]);
      expect(yield* watch.projects).toEqual([]);

      knot.carries(satori, "main");
      knot.pushes(satori, "main", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: push main at bbbb"]);
      expect(yield* watch.projects).toEqual([`satori ${satori}`]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("looks again at a repository whose look failed", () =>
    Effect.gen(function* () {
      const knot = served();
      const watch = yield* follow(knot);
      const refs = knot.answers.find((a) => a.params.collection === "org.tangled.git.refs")!;
      const { status, body } = refs;
      Object.assign(refs, { status: 400, body: { error: "InvalidRequest" } });
      expect(yield* watch.poll).toEqual([]);
      Object.assign(refs, { status, body });
      expect(yield* watch.poll).toEqual([`satori: push main at ${main.slice(0, 4)}`]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("a private repository", () => {
  /** Satori as a private repository. */
  const hidden = () => {
    const knot = served();
    knot.hides(satori);

    return knot;
  };

  /** Until when each project's repository was private. */
  const notes = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      until: number | null;
    }>`select private_until as until from project_repos`;

    return rows.map(({ until }) => until);
  });

  it.effect("runs its pushes and pull requests as Calder's account, and gets its rounds", () =>
    Effect.gen(function* () {
      const knot = hidden();
      const watch = yield* follow(knot, knots.withBot);
      expect(yield* watch.poll).toEqual([`satori: push main at ${main.slice(0, 4)}`]);
      expect(yield* watch.poll).toEqual([]);

      knot.pushes(satori, "topic", sha("a"));
      knot.opens(2);
      knot.submits(hauke, 2, { head: sha("a"), source: { repo: satori, branch: "topic" } });
      expect(yield* watch.poll).toEqual(["satori: #2 at aaaa", "satori: push topic at aaaa"]);

      knot.pushes(satori, "topic", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: #2 at bbbb", "satori: push topic at bbbb"]);
      expect(knot.wrote).toEqual(["round of #2: aaff..bbbb"]);
      expect(knot.logins()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("is none to a controller without the account", () =>
    Effect.gen(function* () {
      const watch = yield* follow(hidden());
      expect(yield* watch.poll).toEqual([]);
      expect(yield* watch.projects).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("hides its runs from before it became public, and only once", () =>
    Effect.gen(function* () {
      const knot = hidden();
      const watch = yield* follow(knot, knots.withBot);
      yield* watch.poll;
      expect(yield* notes).toEqual([Number.MAX_SAFE_INTEGER]);

      const before = Date.now();
      knot.publishes(satori);
      yield* watch.poll;
      const [until] = yield* notes;
      expect(until).toBeGreaterThanOrEqual(before);
      expect(until).toBeLessThanOrEqual(Date.now());

      knot.pushes(satori, "main", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: push main at bbbb"]);
      expect(yield* notes).toEqual([until]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("that was always public hides nothing", () =>
    Effect.gen(function* () {
      const watch = yield* follow(served(), knots.withBot);
      yield* watch.poll;
      expect(yield* notes).toEqual([null]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("holds up no public one while the account's PDS is away", () =>
    Effect.gen(function* () {
      const knot = served();
      knot.fork(fork, knots.org);
      knot.settle(fork, {
        declaration: { owner: knots.org, name: "hidden" },
        spindle: tangled.spindle,
      });
      knot.carries(fork, "main");
      knot.hides(fork);
      knot.failing.set("com.atproto.server.createSession", "down");
      const watch = yield* follow(knot, knots.withBot);
      expect(yield* watch.poll).toEqual([`satori: push main at ${main.slice(0, 4)}`]);

      expect(yield* watch.poll).toEqual([]);
      expect(knot.asked.filter((a) => a.endsWith("createSession"))).toHaveLength(1);

      knot.failing.clear();
      yield* TestClock.adjust("10 seconds");
      expect(yield* watch.poll).toEqual([`hidden: push main at ${main.slice(0, 4)}`]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("rings", () => {
  /** The watch as the controller runs it, with no project to look at. */
  const watching = (
    knot: ReturnType<typeof knots.make>,
    options: Parameters<typeof config>[0] = { tangled },
  ) =>
    Layer.build(
      Layer.fresh(Watch.layer).pipe(
        Layer.provide([
          Layer.succeed(Hosting)({
            offered: () => Effect.undefined,
          } as unknown as Hosting["Service"]),
          Layer.succeed(Projects.Projects)({
            all: () => [],
          } as unknown as Projects.Projects["Service"]),
          Layer.succeed(Intake.Intake)({} as unknown as Intake.Intake["Service"]),
          Layer.succeed(Mirror)({} as unknown as Mirror["Service"]),
          config(options),
          knot.client,
        ]),
      ),
    ).pipe(Effect.map(Context.get(Watch.Watch)));

  it.effect("make one poll a second at most, however many come", () =>
    Effect.gen(function* () {
      const knot = knots.make();
      const polls = () => knot.asked.filter((a) => a === "com.atproto.sync.listRepos").length;

      const watch = yield* watching(knot);

      expect(watch.isPublic(satori)).toBe(false);
      yield* TestClock.adjust(0);
      expect(polls()).toBe(1);
      expect(watch.isPublic(satori)).toBe(true);
      expect(watch.isPublic(fork)).toBe(false);

      // Without a ring, the next poll comes 10 seconds later.
      yield* TestClock.adjust("9 seconds");
      expect(polls()).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(polls()).toBe(2);

      for (let tenth = 0; tenth < 50; tenth++) {
        yield* Effect.replicateEffect(watch.ring, 20, { discard: true });
        yield* TestClock.adjust("100 millis");
      }

      expect(polls()).toBe(2 + 5);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("end when the knot answered after they came, or didn't for 3 seconds", () =>
    Effect.gen(function* () {
      const knot = knots.make();
      knot.hides(satori);
      const watch = yield* watching(knot, knots.withBot);
      yield* TestClock.adjust(0);
      // The knot listed it to Calder's account, and to nobody else.
      expect(knot.asked).toContain("org.tangled.space.listSpaces");
      expect(watch.isPublic(satori)).toBe(false);
      yield* TestClock.adjust("5 seconds");

      knot.publishes(satori);
      const asking = yield* Effect.forkChild(watch.fresh);
      yield* TestClock.adjust(0);
      yield* Fiber.join(asking);
      expect(watch.isPublic(satori)).toBe(true);

      const list = knot.answers.find((a) => a.method === "com.atproto.sync.listRepos")!;
      Object.assign(list, { status: 502 });
      const waiting = yield* Effect.forkChild(watch.fresh);
      yield* TestClock.adjust("2 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(waiting);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("a stranger", () => {
  it.effect("starts nothing with a push to a fork named like the repository", () =>
    Effect.gen(function* () {
      const knot = served();
      const watch = yield* follow(knot);
      yield* watch.poll;

      knot.fork(fork, stranger);
      knot.carries(fork, "main");
      expect(yield* watch.poll).toEqual([]);
      knot.pushes(fork, "main", sha("c"));
      knot.pushes(fork, "topic", sha("c"));
      expect(yield* watch.poll).toEqual([]);
      expect(yield* watch.projects).toEqual([`satori ${satori}`]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("starts nothing with a round, from a fork, without a branch or on another's", () =>
    Effect.gen(function* () {
      const knot = served();
      knot.pushes(satori, "topic", sha("a"));
      const watch = yield* follow(knot);
      yield* watch.poll;

      knot.opens(2);
      knot.submits(stranger, 2, { head: sha("c"), source: { repo: fork, branch: "main" } });
      knot.opens(3);
      knot.submits(stranger, 3, { head: sha("d") });
      expect(yield* watch.poll).toEqual([]);

      knot.opens(4);
      const source = { repo: satori, branch: "topic" };
      knot.submits(hauke, 4, { head: sha("a"), source });
      expect(yield* watch.poll).toEqual(["satori: #4 at aaaa"]);
      knot.submits(stranger, 4, { head: sha("e"), seconds: 61 });
      expect(yield* watch.poll).toEqual([]);
      knot.submits(hauke, 4, { head: sha("f"), seconds: 62 });
      expect(yield* watch.poll).toEqual(["satori: #4 of a fork at ffff"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("rounds of Calder's account", () => {
  const topic = { repo: satori, branch: "topic" };

  /** Satori with a pull request #2 of the branch `topic`, whose newest round is at its tip, `a`. */
  const proposed = (by: string = hauke) => {
    const knot = served();
    knot.pushes(satori, "topic", sha("a"));
    knot.opens(2);
    knot.submits(by, 2, { head: sha("a"), source: topic });

    return knot;
  };

  it.effect(
    "follow each push to a pull request's branch, once, and start no run of their own",
    () =>
      Effect.gen(function* () {
        const knot = proposed();
        const watch = yield* follow(knot, knots.withBot);
        yield* watch.poll;
        expect(knot.wrote).toEqual([]);

        knot.pushes(satori, "topic", sha("b"));
        expect(yield* watch.poll).toEqual(["satori: #2 at bbbb", "satori: push topic at bbbb"]);
        expect(knot.wrote).toEqual(["round of #2: aaff..bbbb"]);
        // The round moves the repository's revision too.
        expect(yield* watch.poll).toEqual([]);
        expect(knot.wrote).toHaveLength(1);

        // The newest round is Calder's own now, which counts as trusted.
        knot.pushes(satori, "topic", sha("c"));
        expect(yield* watch.poll).toEqual(["satori: #2 at cccc", "satori: push topic at cccc"]);
        expect(knot.wrote.slice(1)).toEqual(["round of #2: aaff..cccc"]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("come for a push that the controller missed", () =>
    Effect.gen(function* () {
      const knot = proposed();
      knot.pushes(satori, "topic", sha("b"));
      const watch = yield* follow(knot, knots.withBot);
      yield* watch.poll;
      expect(knot.wrote).toEqual(["round of #2: aaff..bbbb"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "never make a stranger's pull request trusted, though it names the repository's branch",
    () =>
      Effect.gen(function* () {
        const knot = proposed(stranger);
        const watch = yield* follow(knot, knots.withBot);
        yield* watch.poll;
        knot.pushes(satori, "topic", sha("b"));
        expect(yield* watch.poll).toEqual(["satori: push topic at bbbb"]);
        expect(knot.wrote).toEqual([]);
        expect(yield* (yield* watch.pulls).get(satori, 2)).toMatchObject({ offered: false });
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("stop once a stranger submitted a round on top of a collaborator's", () =>
    Effect.gen(function* () {
      const knot = proposed();
      const watch = yield* follow(knot, knots.withBot);
      yield* watch.poll;
      knot.submits(stranger, 2, { head: sha("a"), source: topic, seconds: 61 });
      knot.pushes(satori, "topic", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: push topic at bbbb"]);
      expect(knot.wrote).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "bring in no fork's code, whoever submitted it, and leave closed pull requests alone",
    () =>
      Effect.gen(function* () {
        const knot = served();
        knot.pushes(satori, "topic", sha("a"));
        const watch = yield* follow(knot, knots.withBot);
        yield* watch.poll;

        knot.opens(2);
        knot.submits(hauke, 2, { head: sha("c"), source: { repo: fork, branch: "topic" } });
        knot.opens(3);
        knot.submits(hauke, 3, { head: sha("d") });
        knot.opens(4, { state: "closed" });
        knot.submits(hauke, 4, { head: sha("e"), source: topic });
        // Its branch is gone.
        knot.opens(5);
        knot.submits(hauke, 5, { head: sha("f"), source: { repo: satori, branch: "gone" } });
        yield* watch.poll;
        expect(knot.wrote).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect.each(["before", "after"] as const)(
    "are submitted once when the knot stops answering %s it took one",
    (when) =>
      Effect.gen(function* () {
        const knot = proposed();
        const watch = yield* follow(knot, knots.withBot);
        yield* watch.poll;
        knot.failing.set("org.tangled.review.submitPatch", when);
        knot.pushes(satori, "topic", sha("b"));
        expect(yield* watch.poll).toEqual(["satori: #2 at bbbb", "satori: push topic at bbbb"]);
        yield* watch.poll;
        yield* watch.poll;
        expect(knot.wrote).toEqual(["round of #2: aaff..bbbb"]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("wait while the knot limits its callers", () =>
    Effect.gen(function* () {
      const knot = proposed();
      const watch = yield* follow(knot, knots.withBot);
      yield* watch.poll;
      knot.failing.set("org.tangled.review.submitPatch", "busy");
      knot.pushes(satori, "topic", sha("b"));
      yield* watch.poll;
      expect(knot.wrote).toEqual([]);
      yield* TestClock.adjust("1 second");
      expect(knot.wrote).toEqual(["round of #2: aaff..bbbb"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("wait for the next change when the knot refuses one, and hold up no run", () =>
    Effect.gen(function* () {
      const knot = proposed();
      const watch = yield* follow(knot, { ...knots.withBot, botPassword: "wrong" });
      yield* watch.poll;
      knot.pushes(satori, "topic", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: #2 at bbbb", "satori: push topic at bbbb"]);
      const logins = knot.logins();
      yield* watch.poll;
      expect(knot.logins()).toBe(logins);
      expect(knot.wrote).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("need the account: without it Calder runs the same and writes nothing", () =>
    Effect.gen(function* () {
      const knot = proposed();
      const watch = yield* follow(knot);
      yield* watch.poll;
      knot.pushes(satori, "topic", sha("b"));
      expect(yield* watch.poll).toEqual(["satori: #2 at bbbb", "satori: push topic at bbbb"]);
      expect(knot.wrote).toEqual([]);
      expect(knot.logins()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("a repository named like a project of Gitea's", () => {
  it.effect("takes nothing over: neither the project nor its secrets", () =>
    Effect.gen(function* () {
      const watch = yield* follow(served(), {
        projects: { satori: { repo: "o/satori", defaultBranch: "main", secrets: { a: "a" } } },
      });

      expect(yield* watch.poll).toEqual([]);
      expect(yield* watch.projects).toEqual(["satori o/satori"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
