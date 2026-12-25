// The merge queue over real Git: the mirror merges, and only the generation, the runs and Gitea are fakes.
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gitea } from "#/controller/Gitea.ts";
import { Hosting } from "#/controller/Forge.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { layer as merges, Merges } from "#/controller/Merges.ts";
import * as Mirror from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import { unused } from "./drive.ts";
import * as forge from "./forge.ts";
import { insertRun, insertStep, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/**
 * app, whose `gen/list` names the files in `in/`, with the pull requests #1 to #`count`, all green, behind main
 * and requested in order. Each adds `in/n<pr>`, or `in/bad` where it is `bad`. `turn` is a tick of the queue
 * and the end of every run it made: one fails when its tree has `in/bad`, or a list that isn't fresh.
 */
const setup = (count: number, bad: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const state = mkdtempSync(join(tmpdir(), "calder-state-"));
    const dir = mkdtempSync(join(tmpdir(), "calder-forge-"));
    const work = join(dir, "work");
    const remote = join(dir, "app.git");

    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", args, {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      }).trim();

    /** Commits `in/<name>` on top of `from` as `branch`, with the list it makes, and pushes it. */
    const push = (branch: string, from: string | null, name: string) => {
      if (from !== null) git("-C", work, "checkout", "-q", "-B", branch, from);
      mkdirSync(join(work, "in"), { recursive: true });
      mkdirSync(join(work, "gen"), { recursive: true });
      writeFileSync(join(work, "in", name), `${name}\n`);
      const names = readdirSync(join(work, "in")).toSorted();
      writeFileSync(join(work, "gen", "list"), names.map((n) => `${n}\n`).join(""));
      git("-C", work, "add", "-A");
      git("-C", work, "commit", "-q", "-m", name);
      git("-C", work, "push", "-q", "--force", remote, `HEAD:refs/heads/${branch}`);

      return git("-C", work, "rev-parse", "HEAD");
    };

    git("init", "-q", "--bare", remote);
    git("init", "-q", "-b", "main", work);
    const start = push("main", null, "a");

    for (let pr = 1; pr <= count; pr++) push(`pr-${pr}`, start, pr === bad ? "bad" : `n${pr}`);
    // Main moved on since they branched off.
    push("main", start, "z");

    const at = (ref: string) => git("--git-dir", remote, "rev-parse", ref);

    const inputs = (repo: string, sha: string) =>
      git("--git-dir", repo, "ls-tree", "--name-only", sha, "in/").replaceAll("in/", "");

    /** Whether a commit's checks pass. */
    const good = (sha: string) =>
      git("--git-dir", remote, "show", `${sha}:gen/list`) === inputs(remote, sha) &&
      !inputs(remote, sha).split("\n").includes("bad");

    /** The members each generation was for, by the files it read. */
    const builds: Array<string> = [];
    const comments: Array<string> = [];
    const trains: Array<{ readonly id: string; readonly passed: boolean }> = [];
    const landed: Array<string> = [];
    let clock = 100;

    for (let pr = 1; pr <= count; pr++) {
      yield* insertRun(`app-${pr}`, {
        at: pr,
        sha: at(`pr-${pr}`),
        event: JSON.stringify({ _tag: "PullRequest", number: pr, base: "main", head: `pr-${pr}` }),
      });
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', ${pr}, 'main', 'waiting', null, ${pr})`;
    }

    /** Each generation waits here first. */
    const gate: { wait: Effect.Effect<void> } = { wait: Effect.void };

    const build: Mirror.Build = (sha, _attr, link) =>
      gate.wait.pipe(
        Effect.map(() => {
          const names = inputs(join(state, "mirrors", "app.git"), sha);
          builds.push(names.replaceAll("\n", " "));
          const out = mkdtempSync(join(tmpdir(), "calder-output-"));
          mkdirSync(join(out, "gen"));
          writeFileSync(join(out, "gen", "list"), `${names}\n`);
          symlinkSync(out, link);
        }),
      );

    const generation: Mirror.Generation = {
      generated: ["generated"],
      build,
      regenerated: [],
      regenerate: unused,
    };

    const project: Project = {
      name: "app",
      repo: "o/app",
      defaultBranch: "main",
      targets: null,
      secrets: {},
    };

    const projects = Layer.succeed(Projects)({
      get: () => project,
      all: () => [project],
      byRepo: unused,
      moved: unused,
    });

    const gitea: Partial<Gitea["Service"]> = {
      pull: (_repo, pr) =>
        Effect.sync(() => {
          const sha = at(`pr-${pr}`);

          return {
            number: pr,
            title: "title",
            state: landed.includes(sha) ? "merged" : "open",
            sha,
            head: `pr-${pr}`,
            base: "main",
            fork: false,
            offered: true,
          };
        }),
      head: () => Effect.sync(() => at("main")),
      mergePull: (_repo, pr) =>
        Effect.sync(() => {
          const sha = at(`pr-${pr}`);
          git("--git-dir", remote, "update-ref", "refs/heads/main", sha);
          landed.push(sha);
        }),
      comment: (_repo, pr, body) =>
        Effect.sync(() => comments.push(`#${pr}: ${body}`)).pipe(Effect.as(1)),
    };

    /** The processes that run now. */
    let active = 0;

    const processes = Layer.effect(ChildProcessSpawner.ChildProcessSpawner)(
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        ChildProcessSpawner.make((command) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              active++;
            }),
            () =>
              Effect.sync(() => {
                active--;
              }),
          ).pipe(Effect.andThen(spawner.spawn(command))),
        ),
      ),
    ).pipe(
      Layer.provide(
        BunChildProcessSpawner.layer.pipe(Layer.provide([BunFileSystem.layer, BunPath.layer])),
      ),
    );

    /**
     * Until the queue waits for its clock or for a generation. Its processes take real time, and all it does
     * between two of them takes a few turns of the event loop.
     */
    const idle = Effect.promise(async () => {
      // oxlint-disable-next-line schnau/no-polling-loop-in-tests -- it ends on the count of processes, which load only delays
      for (let quiet = 0; quiet < 200; quiet = active === 0 ? quiet + 1 : 0)
        await new Promise((resolve) => setImmediate(resolve));
    });

    const ports = forge.gitea(gitea as Gitea["Service"]);

    const hosting = Layer.effect(Hosting)(
      Effect.map(Hosting, (port) => ({
        ...port,
        remote: () =>
          Effect.succeed({
            url: remote,
            env: {},
            refs: ["+refs/heads/*:refs/heads/*", "+refs/calder/check/*:refs/calder/check/*"],
          }),
        push: () => Effect.succeed({ url: remote, env: {} }),
      })),
    ).pipe(Layer.provideMerge(ports));

    const settings = config({ stateDir: state });

    /** The mirror, with `generation` as what a project's `generated` outputs build. */
    const mirror = Layer.effect(Mirror.Mirror)(
      Effect.map(Mirror.Mirror, (real) => ({
        ...real,
        hasPipeline: () => Effect.succeed(true),
        merge: (name, ours, theirs, message) => real.merge(name, ours, theirs, message, generation),
        train: (name, base, heads, _generation, from) =>
          real.train(name, base, heads, generation, from),
      })),
    ).pipe(Layer.provide(Mirror.layer), Layer.provide([settings, projects, processes, hosting]));

    const runs = Layer.succeed(Runs)({
      create: ({ event, sha }) =>
        Effect.gen(function* () {
          const id = `app-${++clock}`;
          yield* insertRun(id, {
            at: clock,
            sha,
            status: "running",
            branch: event._tag === "Check" ? event.ref : "",
            event: JSON.stringify(event),
          });

          return { id } as never;
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
      cancel: (id) =>
        sql`update runs set status = 'cancelled' where id = ${id}`.pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      rerun: unused,
      ensure: unused,
      audit: unused,
      local: (_claim, effect) => effect,
    });

    const jobs = Layer.succeed(Jobs)({
      run: unused,
      adopted: () => [],
      reattach: unused,
      settled: unused,
      released: unused,
      abandon: unused,
      authorize: unused,
      get: () => undefined,
      active: () => [],
    });

    const layer = merges.pipe(
      Layer.provide([
        Layer.succeed(SqlClient.SqlClient)(sql),
        mirror,
        hosting,
        projects,
        processes,
        runs,
        jobs,
        settings,
      ]),
    );

    /** A look of the queue, and what it makes then, unless that waits for `hooks.generate`. */
    const tick = TestClock.adjust("30 seconds").pipe(Effect.andThen(idle));

    /** Ends the runs that run, and runs each pull request's new head. */
    const check = Effect.gen(function* () {
      const running = yield* sql<{
        id: string;
        sha: string;
      }>`select id, sha from runs where status = 'running'`;

      for (const { id, sha } of running) {
        const passed = good(sha);
        trains.push({ id, passed });
        yield* sql`update runs set status = ${passed ? "passed" : "failed"} where id = ${id}`;

        if (!passed) yield* insertStep(id, "check", { status: "failed", errorTag: "TaskFailed" });
      }

      for (let pr = 1; pr <= count; pr++) {
        const sha = at(`pr-${pr}`);
        const known = yield* sql`select 1 from runs where sha = ${sha}`;

        if (known.length === 0)
          yield* insertRun(`app-${++clock}`, {
            at: clock,
            sha,
            status: good(sha) || pr === bad ? "passed" : "failed",
            event: JSON.stringify({
              _tag: "PullRequest",
              number: pr,
              base: "main",
              head: `pr-${pr}`,
            }),
          });
      }
    });

    return {
      sql,
      layer,
      gate,
      builds,
      comments,
      trains,
      push,
      at,
      good,
      idle,
      tick,
      turn: check.pipe(Effect.andThen(tick)),
      show: (sha: string, file: string) => git("--git-dir", remote, "show", `${sha}:${file}`),
      contains: (pr: number) =>
        git("--git-dir", remote, "branch", "--contains", at(`pr-${pr}`)).includes("main"),
    };
  });

describe("the merge queue over Git", () => {
  it.effect(
    "halves a failed train whose files are generated, and lands each part with its own",
    () =>
      Effect.gen(function* () {
        const queue = yield* setup(4, 3);
        const { sql, builds, comments, trains, at, good, tick, turn, contains } = queue;

        const mains = yield* Effect.gen(function* () {
          const mains: Array<string> = [];
          yield* tick;

          for (let i = 0; i < 8; i++) {
            yield* turn;

            if (mains.at(-1) !== at("main")) mains.push(at("main"));
          }

          return mains;
        }).pipe(Effect.provide(queue.layer));

        expect([1, 2, 3, 4].filter(contains)).toEqual([1, 2, 4]);
        expect(mains.map(good)).toEqual(mains.map(() => true));
        // All four, then the first two, which land, then #3 alone on top of them.
        expect(trains.map((t) => t.passed)).toEqual([false, true, false]);
        // One generation for each, one before anybody knew which files are generated, and #4's own update.
        expect(builds).toHaveLength(5);
        expect(comments.filter((c) => c.startsWith("#3") && c.includes("took this out"))).toEqual([
          "#3: Calder took this out of the merge queue: merged after #1 and #2, which landed without it, it fails train runs app-101, app-103. A push to it, or `calder merge app 3`, queues it again.",
        ]);
        expect(yield* sql`select pr, status from merges order by pr`).toEqual([
          { pr: 1, status: "merged" },
          { pr: 2, status: "merged" },
          { pr: 3, status: "waiting" },
          { pr: 4, status: "merged" },
        ]);
      }).pipe(Effect.provide(sqlite)),
    30_000,
  );

  it.effect(
    "sets the last member aside without running it again, once those before it landed",
    () =>
      Effect.gen(function* () {
        const queue = yield* setup(3, 3);
        const { trains, comments, at, good, tick, turn, contains } = queue;
        yield* tick.pipe(
          Effect.andThen(Effect.repeat(turn, { times: 4 })),
          Effect.provide(queue.layer),
        );
        expect([1, 2, 3].filter(contains)).toEqual([1, 2]);
        expect(good(at("main"))).toBe(true);
        expect(trains.map((t) => t.passed)).toEqual([false, true]);
        expect(comments.at(-1)).toContain("it fails train run app-101.");
      }).pipe(Effect.provide(sqlite)),
    30_000,
  );

  it.effect(
    "halves a failed train on a base that moved since, and generates for what it merges there",
    () =>
      Effect.gen(function* () {
        const queue = yield* setup(4, 4);
        const { builds, trains, push, at, good, show, tick, turn, contains } = queue;
        yield* Effect.gen(function* () {
          yield* tick;
          builds.length = 0;
          push("main", at("main"), "pushed");
          yield* turn;
          // The first half of the failed train, merged on the new base.
          expect(builds).toEqual(["a n1 n2 pushed z"]);
          yield* Effect.repeat(turn, { times: 5 });
        }).pipe(Effect.provide(queue.layer));
        expect([1, 2, 3, 4].filter(contains)).toEqual([1, 2, 3]);
        expect(good(at("main"))).toBe(true);
        expect(show("main", "gen/list")).toBe("a\nn1\nn2\nn3\npushed\nz");
        expect(trains[0]?.passed).toBe(false);
      }).pipe(Effect.provide(sqlite)),
    30_000,
  );

  it.effect(
    "makes a running train anew once its base moved, with one generation",
    () =>
      Effect.gen(function* () {
        const queue = yield* setup(3, 0);
        const { sql, builds, trains, push, at, show, tick, turn } = queue;
        yield* Effect.gen(function* () {
          yield* tick;
          builds.length = 0;
          push("main", at("main"), "pushed");
          yield* tick;
          expect(builds).toEqual(["a n1 n2 n3 pushed z"]);
          yield* turn;
          yield* turn;
        }).pipe(Effect.provide(queue.layer));
        expect(show("main", "gen/list")).toBe("a\nn1\nn2\nn3\npushed\nz");
        expect(trains).toEqual([{ id: "app-102", passed: true }]);
        expect(yield* sql`select status from runs where id = 'app-101'`).toEqual([
          { status: "cancelled" },
        ]);
      }).pipe(Effect.provide(sqlite)),
    30_000,
  );

  it.effect("says which pull requests it makes a train of, and since when", () =>
    Effect.gen(function* () {
      const queue = yield* setup(2, 0);
      const generated = yield* Deferred.make<void>();
      queue.gate.wait = Deferred.await(generated);
      const before = Date.now();

      const [making, after] = yield* Effect.gen(function* () {
        const merges = yield* Merges;
        const hold = Effect.map(merges.queue("app"), (bases) => bases[0]?.hold);
        yield* TestClock.adjust("1 second");

        yield* queue.idle;
        const making = yield* hold;
        yield* Deferred.succeed(generated, undefined);
        yield* queue.idle;
        yield* queue.tick;

        return [making, yield* hold] as const;
      }).pipe(Effect.provide(queue.layer));

      expect(making).toMatchObject({ _tag: "Making", prs: [1, 2], update: false });
      expect(making?._tag === "Making" && making.since! >= before).toBe(true);
      expect(after).toMatchObject({ _tag: "Train", prs: [1, 2] });
    }).pipe(Effect.provide(sqlite)),
  );
});
