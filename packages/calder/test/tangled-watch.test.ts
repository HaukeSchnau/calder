import { describe, expect, it } from "@effect/vitest";
import type { Domain } from "@calder-ci/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { Closes } from "#/controller/Closes.ts";
import type { ProjectConfig } from "#/controller/Config.ts";
import { Hosting } from "#/controller/Forge.ts";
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
const follow = (
  knot: ReturnType<typeof knots.make>,
  projects: Readonly<Record<string, ProjectConfig>> = {},
) =>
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
        Layer.provide([
          Layer.succeed(Mirror)({
            fetch: () => Effect.void,
            hasPipeline: () => Effect.succeed(true),
          } as unknown as Mirror["Service"]),
          Layer.succeed(Runs)({ ensure } as unknown as Runs["Service"]),
          Layer.succeed(Closes)({ close: () => Effect.void, catchUp: () => Effect.void }),
        ]),
        Layer.provideMerge(Projects.layer),
        Layer.provideMerge(Layer.fresh(Layer.mergeAll(Tangled.hosting, Tangled.pulls))),
        Layer.provideMerge(Layer.fresh(Knot.layer)),
        Layer.provide([config({ tangled, projects }), knot.client]),
      ),
    );

    const { poll } = yield* Watch.make.pipe(Effect.provide(services));
    const settled = Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
    // The startup scan enrolls what already carries a pipeline.
    yield* settled;

    return {
      started,
      projects: Effect.map(Effect.provide(Projects.Projects, services), (p) =>
        p.all().map(({ name, repo }) => `${name} ${repo}`),
      ),
      /** The runs that one poll starts. */
      poll: Effect.gen(function* () {
        const before = started.length;
        yield* poll;
        yield* settled;

        return started.slice(before);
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

describe("rings", () => {
  it.effect("make one poll a second at most, however many come", () =>
    Effect.gen(function* () {
      const knot = knots.make();
      const polls = () => knot.asked.filter((a) => a === "com.atproto.sync.listRepos").length;

      const watch = yield* Layer.build(
        Watch.layer.pipe(
          Layer.provide([
            Layer.succeed(Hosting)({
              offered: () => Effect.undefined,
            } as unknown as Hosting["Service"]),
            Layer.succeed(Projects.Projects)({
              all: () => [],
            } as unknown as Projects.Projects["Service"]),
            Layer.succeed(Intake.Intake)({} as unknown as Intake.Intake["Service"]),
            config({ tangled }),
            knot.client,
          ]),
        ),
      ).pipe(Effect.map(Context.get(Watch.Watch)));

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
    }).pipe(Effect.scoped),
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

describe("a repository named like a project of Gitea's", () => {
  it.effect("takes nothing over: neither the project nor its secrets", () =>
    Effect.gen(function* () {
      const watch = yield* follow(served(), { satori: { repo: "o/satori", secrets: { a: "a" } } });
      expect(yield* watch.poll).toEqual([]);
      expect(yield* watch.projects).toEqual(["satori o/satori"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
